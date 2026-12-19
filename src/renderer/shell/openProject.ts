// Opening a project's conversation and Manta's own (UI build plan rows 1–3). Until the project page lands (P2) a project opens on its Conversation: the box picks the project's
// conversation (`agents:open-project-chat`), the window is selected, and the store's navigation counter closes whatever full-pane view was over it. Both outcomes are the caller's:
// a window opens, or the sentence that says why not is thrown.
//
// The project last opened from the new shell is remembered here so the sidebar can mark its row while that window is the one on screen (the box maps a project to its window; the
// store only knows windows).

import { useSyncExternalStore } from "react";
import { openConversation } from "../agents/conversationActions";
import { openChatWindow } from "../agents/useOpenTask";
import { errText } from "../agents/agentsView";

export type OpenedProject = { slug: string; tmuxSession: string; windowIndex: number } | null;

let opened: OpenedProject = null;
const listeners = new Set<() => void>();

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The project whose conversation was last opened from the new shell. */
export const useOpenedProject = (): OpenedProject => useSyncExternalStore(subscribe, () => opened, () => null);

export async function openProject(slug: string): Promise<void> {
  const r = await window.api.agentsOpenProjectChat({ project: slug });
  await openChatWindow(r.tmuxSession, r.windowIndex);
  opened = { slug, tmuxSession: r.tmuxSession, windowIndex: r.windowIndex };
  for (const l of listeners) l();
}

/** Manta's own conversation: its newest, or a first one (the lead's row of today's Agents section does the same). Answers the window it opened. */
export async function openManta(leadSlug: string): Promise<{ tmuxSession: string; windowIndex: number }> {
  const w = await openConversation(leadSlug, null);
  opened = null;
  for (const l of listeners) l();
  return w;
}

/** The sentence for a failed open, after "Couldn’t open X:". */
export const openFailure = (name: string, e: unknown): string => `Couldn’t open ${name}: ${errText(e).replace(/[.\s]+$/, "")}.`;

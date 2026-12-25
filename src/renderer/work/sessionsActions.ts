// What the Sessions tab's header does (UI build plan row 12, P5; A5.4). New chat is the sidebar "+" (a new-session draft in the workspace, which the store opens over the page).

import { useStore } from "../store";

/** New chat: the same call the sidebar's "+" makes. */
export function newChat(tmuxSession: string): void {
  useStore.getState().createDraft({ projectName: tmuxSession });
}

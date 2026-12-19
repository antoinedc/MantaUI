// What the Sessions tab's header does (UI build plan row 12, P5; A5.4). Both go through today's paths: New chat is the sidebar "+" (a new-session draft in the workspace, which the store
// opens over the page), New terminal asks the box for a plain terminal window in the workspace's folder (`tmux:new-window`, no chat mode) and then selects it.

import { errText } from "../agents/agentsView";
import { useStore } from "../store";

/** New chat: the same call the sidebar's "+" makes. */
export function newChat(tmuxSession: string): void {
  useStore.getState().createDraft({ projectName: tmuxSession });
}

/** New terminal: a plain terminal window in `cwd`; its tmux index. Throws the sentence that says why not. */
export async function newTerminal(tmuxSession: string, cwd: string): Promise<number> {
  let created;
  try {
    created = await window.api.tmuxNewWindow({ sessionName: tmuxSession, windowName: "Terminal", cwd, chatMode: false });
  } catch (e) {
    throw new Error(`Couldn’t open a terminal: ${errText(e).replace(/[.\s]+$/, "")}.`);
  }
  await useStore.getState().refresh();
  return created.windowIndex;
}

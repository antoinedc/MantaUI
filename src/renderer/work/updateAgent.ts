// "Update dev…", "Update" on a Team row and "New agent": open Manta's own conversation and put the words in its message box, cursor at the end, so the person finishes the sentence. Nothing is sent
// (UI build plan row 20, A7.1). It is the app's existing way of filling a composer without sending: the store's `seedPrompt` (the Inbox's "Start a session" and "Quote in new session" use it)
// and the request to put the cursor in that conversation's box (`composerFocus`, which ⌘T uses). A composer that already holds a draft keeps it: the words go on a new line after it (`withPrefill`, applied by the chat panel's seed effect).
//
// It throws why not (no conversation could be opened, or it has no session yet); the caller shows it.

import { leadAgent } from "../agentDispatch";
import { usePackageAgents } from "../packageAgents";
import { FOCUS_COMPOSER_EVENT, type FocusComposerDetail } from "../composerFocus";
import { openManta } from "../shell/openProject";
import { useStore } from "../store";

/** Opens Manta's conversation (the lead's slug) and fills its composer with `text`. */
export async function openMantaWith(leadSlug: string, text: string): Promise<void> {
  const w = await openManta(leadSlug);
  const win = useStore.getState().projects.find((p) => p.tmuxSession === w.tmuxSession)?.windows.find((x) => x.index === w.windowIndex);
  const sessionId = win?.opencodeSessionId;
  if (!sessionId) throw new Error("Manta's conversation has no session to type in yet. Try again in a moment.");
  useStore.getState().setSeedPrompt({ sid: sessionId, text });
  window.dispatchEvent(new CustomEvent<FocusComposerDetail>(FOCUS_COMPOSER_EVENT, { detail: { sessionId } }));
}

/** The lead's slug for the open helpers; "manta" until the list loads (the same fallback the sidebar's Manta row uses). */
export function useLeadSlug(): string {
  const { agents } = usePackageAgents();
  return leadAgent(agents)?.slug ?? "manta";
}

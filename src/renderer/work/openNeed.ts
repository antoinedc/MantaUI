// What a row of Needs you does when the card can't answer it (UI build plan P11; the old Needs-you page is gone). Each kind goes where it is answered:
// a change the Architect proposes → Team ("Waiting for your click"); a chat's pending question the box couldn't keep, or a chat waiting for a permission → that chat (opened again in a window when it was closed); a task that ended needing a decision → the task's
// session; a tracker hold the card has no answer for → Manta's conversation in the project (what the old page's button did). Both outcomes are shown: a window opens, or a toast says why not.

import { useCallback } from "react";
import { openChatWindow } from "../agents/useOpenTask";
import { openJobSession, backgroundApi } from "../backgroundRun";
import { errText } from "../agents/agentsView";
import { useStore } from "../store";
import { findConversationOwner } from "../threadOwner";
import type { OtherAction, OtherNeed } from "./needsCards";

/** Run the action of one row. Throws a sentence when it can't be done. */
export async function openNeedAction(action: OtherAction, openTeam: () => void): Promise<void> {
  switch (action.kind) {
    case "team":
      openTeam();
      return;
    case "project-chat": {
      const r = await window.api.agentsOpenProjectChat({ project: action.project });
      await openChatWindow(r.tmuxSession, r.windowIndex);
      return;
    }
    case "session": {
      const st = useStore.getState();
      await st.refresh();
      const owner = await findConversationOwner(action.sessionId);
      if (!owner) {
        // a closed chat is opened again where it was: its own session in a window of its project's workspace (the box says so in a sentence when it is gone)
        const r = action.fallbackSlug ? await window.api.agentsOpenChat({ slug: action.fallbackSlug }) : await window.api.agentsOpenSessionChat({ sessionId: action.sessionId });
        await openChatWindow(r.tmuxSession, r.windowIndex);
        return;
      }
      await st.activateWindow(owner.tmuxSession, owner.windowIndex);
      return;
    }
    case "job": {
      const r = await openJobSession(action.jobId, {
        open: (input) => backgroundApi().delegateOpenSession(input),
        select: async (tmuxSession, windowIndex) => {
          const st = useStore.getState();
          await st.refresh();
          await st.activateWindow(tmuxSession, windowIndex);
        },
      });
      if (!r.ok) throw new Error(r.error);
    }
  }
}

/**
 * The handler Home and the Overview give their Needs you: it runs the row's action and reports a failure as a toast. `showChat` runs after a window was selected: a project's
 * page stays over the selection of its own conversation window (`keepWmView`), so the page has to move to that conversation or the press would show nothing.
 */
export function useOpenNeed(openTeam: () => void, showChat: () => void): (need: OtherNeed) => void {
  const pushAppToast = useStore((s) => s.pushAppToast);
  return useCallback(
    (need) => {
      openNeedAction(need.open, openTeam).then(
        () => {
          if (need.open.kind !== "team") showChat();
        },
        (e: unknown) => pushAppToast({ tone: "error", message: `Couldn’t open “${need.title}”: ${errText(e)}` }),
      );
    },
    [openTeam, showChat, pushAppToast],
  );
}

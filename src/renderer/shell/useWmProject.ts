// The project's page for App (UI build plan rows 3–5, P2): which project and tab is open, the tab choices, and "Show where it started". App owns `wmView`; this hook is what the page needs
// around it, so App.tsx gains a few lines and not the logic.
//
//   Overview       the new page (work/Overview.tsx); the chat and terminal panels step aside, as for Home
//   Artifacts      the new page (work/ArtifactsScreen.tsx), in the same slot; it needs no window
//   Conversation   today's chat panel of the project's window, under the project's own top bar: choosing the tab asks the box for the project's conversation and selects its window
//   File explorer  today's Explorer, open and expanded over that same chat panel; leaving the tab closes it again

import { useCallback, useEffect, useState } from "react";
import { errText } from "../agents/agentsView";
import { setExpanded, setRightPanel, setTreeOpen } from "../explorer/explorerStore";
import { useStore } from "../store";
import { useWorkRead } from "../work/useWorkRead";
import { endVisit } from "../work/projectVisit";
import { requestShowWhere } from "../work/showWhere";
import { openFailure, openProject, openSessionWindow, projectWindowIsActive } from "./openProject";
import { tabNeedsWindow, type ProjectTab, type WmView } from "./wmView";

/** Selecting a window closes the new shell's page over it, unless it is the project's own page asking for its window. */
export const keepWmView = (v: WmView): WmView => (v?.page === "project" && projectWindowIsActive(v.slug) ? v : null);

export function useWmProject({ wm, wmView, setWmView, blocked, activeChatSessionId }: {
  wm: boolean;
  wmView: WmView;
  setWmView: (v: WmView) => void;
  /** Another full-pane page (Team, Schedules) is over it. */
  blocked: boolean;
  activeChatSessionId: string | null;
}) {
  const pushAppToast = useStore((s) => s.pushAppToast);
  // keyed on `wm`: the switch comes on after the first render (the box's capabilities arrive), and the read is asked for then
  const home = useWorkRead(wm ? () => window.api.workHome() : null, wm);
  const [busy, setBusy] = useState<ProjectTab | null>(null);
  const view = wm && !blocked && wmView?.page === "project" ? wmView : null;
  const slug = view?.slug ?? null;
  const name = slug ? (home.data?.projects.find((p) => p.slug === slug)?.name ?? slug) : "";
  const tab = view?.tab ?? null;

  const open = useCallback((s: string) => setWmView({ page: "project", slug: s, tab: "overview" }), [setWmView]);

  const selectTab = useCallback(
    async (next: ProjectTab) => {
      if (!slug || !tab || busy || next === tab) return;
      // the window is open already when moving between Conversation and File explorer; from a page of the new shell (Overview, Artifacts) it is opened first
      if (tabNeedsWindow(next) && !tabNeedsWindow(tab)) {
        setBusy(next);
        try {
          await openProject(slug);
        } catch (e) {
          pushAppToast({ tone: "error", message: openFailure(name, e) });
          return;
        } finally {
          setBusy(null);
        }
      }
      setWmView({ page: "project", slug, tab: next });
    },
    [slug, tab, busy, name, pushAppToast, setWmView],
  );

  // the Explorer tab is today's Explorer, open and expanded over the project's chat; it closes when the tab does
  const filesSession = tab === "files" ? activeChatSessionId : null;
  useEffect(() => {
    if (!filesSession) return;
    setRightPanel(filesSession, "explorer");
    setTreeOpen(filesSession, true);
    setExpanded(filesSession, true);
    return () => setRightPanel(filesSession, "none");
  }, [filesSession]);

  // the page is over until it is left: what a visit holds (`projectVisit.ts`) goes with it
  useEffect(() => {
    if (!slug) return;
    return () => endVisit(slug);
  }, [slug]);

  // A task started in the project's own conversation shows it under the project's Conversation tab. One that started in another conversation (a chat the person opened) is not the project's
  // Conversation: its window is selected and the project's page closes, as it does for any window chosen from outside.
  const showWhere = useCallback(
    async (project: string, from: { sessionId: string; messageId: string }) => {
      let own: boolean;
      try {
        ({ own } = await openSessionWindow(project, from.sessionId));
      } catch (e) {
        throw new Error(`Couldn’t open the conversation: ${errText(e).replace(/[.\s]+$/, "")}.`);
      }
      setWmView(own ? { page: "project", slug: project, tab: "conversation" } : null);
      requestShowWhere(from);
    },
    [setWmView],
  );

  return { view, name, open, selectTab, busy, showWhere };
}

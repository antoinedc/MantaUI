// The project's page for App (UI build plan rows 3–5, P2): which project and tab is open, the tab choices, and "Show where it started". App owns `wmView`; this hook is what the page needs
// around it, so App.tsx gains a few lines and not the logic.
//
//   Overview       the new page (work/Overview.tsx); the chat and terminal panels step aside, as for Home
//   Artifacts      the new page (work/ArtifactsScreen.tsx), in the same slot; it needs no window
//   Conversation   today's chat panel of the project's window, under the project's own top bar: choosing the tab asks the box for the project's conversation and selects its window
//   File explorer  today's Explorer, open and expanded over that same chat panel; leaving the tab closes it again
//   Sessions       the new page (work/SessionsTab.tsx); one of its sessions opens in the same slot (an agent's read-only view) or, for a terminal, as today's terminal under its own bar

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errText } from "../agents/agentsView";
import { getExplorerSession, isEffectivelyExpanded, setExpanded, setRightPanel, setTreeOpen, useExplorerFillsContent } from "../explorer/explorerStore";
import { useStore } from "../store";
import { useWorkRead } from "../work/useWorkRead";
import { endVisit } from "../work/projectVisit";
import type { SessionsActions } from "../work/SessionsTab";
import { requestShowWhere } from "../work/showWhere";
import { openFailure, openProject, openSessionWindow, projectWindowIsActive } from "./openProject";
import { forgetTabsExcept, rememberedTab, rememberTab } from "./projectTabMemory";
import { tabNeedsWindow, type ProjectTab, type SessionTarget, type WmView } from "./wmView";

/** Is the terminal window the project's page opened (its terminal view) the one on screen? */
function terminalWindowIsActive(v: NonNullable<WmView> & { page: "project" }): boolean {
  const t = v.session;
  if (t?.kind !== "terminal") return false;
  const s = useStore.getState();
  return s.activeProjectName === t.tmuxSession && s.activeWindowByProject[t.tmuxSession] === t.windowIndex;
}

/** Selecting a window closes the new shell's page over it, unless it is the project's own page asking for its window (its conversation, or a terminal it opened). */
export const keepWmView = (v: WmView): WmView => (v?.page === "project" && (projectWindowIsActive(v.slug) || terminalWindowIsActive(v)) ? v : null);

export function useWmProject({ wmView, setWmView, activeChatSessionId }: {
  wmView: WmView;
  setWmView: (v: WmView) => void;
  activeChatSessionId: string | null;
}) {
  const pushAppToast = useStore((s) => s.pushAppToast);
  const home = useWorkRead(() => window.api.workHome(), 0);
  const [busy, setBusy] = useState<ProjectTab | null>(null);
  const view = wmView?.page === "project" ? wmView : null;
  const slug = view?.slug ?? null;
  const name = slug ? (home.data?.projects.find((p) => p.slug === slug)?.name ?? slug) : "";
  const tab = view?.tab ?? null;

  // The tab a page was on is remembered as it changes, so that the next plain "open this project" returns to it (`projectTabMemory.ts`).
  useEffect(() => {
    if (slug && tab) rememberTab(slug, tab);
  }, [slug, tab]);

  // A project the box no longer lists is gone: its remembered tab goes with it (only on a read that answered with projects, so a box that is starting up forgets nothing).
  const listedSlugs = home.data?.projects.map((p) => p.slug).join("\n");
  useEffect(() => {
    if (listedSlugs) forgetTabsExcept(listedSlugs.split("\n"));
  }, [listedSlugs]);

  // A request that needs the project's window is slow (the box answers, the tree is re-listed). Until it lands, anything the person does next supersedes it: another project, Home, another tab or
  // window. `begin()` starts one: `isCurrent` is asked before the window is selected (a superseded request selects nothing), `landed` before the page is set (the page may only have moved by this
  // request's own selecting its window, which closes it for a moment: back to where it started, or none).
  const latestOpen = useRef(0);
  const viewRef = useRef(wmView);
  viewRef.current = wmView;
  const begin = () => {
    const mine = ++latestOpen.current;
    const from = viewRef.current;
    return {
      isCurrent: () => latestOpen.current === mine && viewRef.current === from,
      landed: () => latestOpen.current === mine && (viewRef.current === from || viewRef.current === null),
    };
  };

  // Open a project's page: on `to` where the caller names a tab, otherwise on the tab it was left on (Overview for a project never opened). Conversation and File explorer are today's chat panel and
  // Explorer, so the project's window is selected first; a window that can't be opened is said in a toast and the page opens on the Overview instead, where nothing needs the window.
  const homeProjects = home.data?.projects;
  const open = useCallback(
    (s: string, to?: ProjectTab) => {
      const want = to ?? rememberedTab(s);
      const req = begin();
      if (!tabNeedsWindow(want)) {
        setWmView({ page: "project", slug: s, tab: want });
        return;
      }
      void (async () => {
        let tabNow: ProjectTab = want;
        try {
          if (!(await openProject(s, req.isCurrent))) return;
        } catch (e) {
          if (!req.isCurrent()) return; // nobody is waiting for it any more
          pushAppToast({ tone: "error", message: openFailure(homeProjects?.find((p) => p.slug === s)?.name ?? s, e) });
          tabNow = "overview";
        }
        if (req.landed()) setWmView({ page: "project", slug: s, tab: tabNow });
      })();
    },
    [setWmView, pushAppToast, homeProjects],
  );

  const selectTab = useCallback(
    async (next: ProjectTab) => {
      if (!slug || !tab || busy || next === tab) return;
      const req = begin();
      // the window is open already when moving between Conversation and File explorer; from a page of the new shell (Overview, Artifacts) it is opened first
      if (tabNeedsWindow(next) && !tabNeedsWindow(tab)) {
        setBusy(next);
        try {
          if (!(await openProject(slug, req.isCurrent))) return;
        } catch (e) {
          if (req.isCurrent()) pushAppToast({ tone: "error", message: openFailure(name, e) });
          return;
        } finally {
          setBusy(null);
        }
      }
      if (req.landed()) setWmView({ page: "project", slug, tab: next });
    },
    [slug, tab, busy, name, pushAppToast, setWmView],
  );

  // the Explorer tab is today's Explorer, open and expanded over the project's chat; it closes when the tab does
  const filesSession = tab === "files" ? activeChatSessionId : null;
  const explorerFills = useExplorerFillsContent(filesSession);
  const filled = useRef(false);
  useEffect(() => {
    if (!filesSession) return;
    filled.current = false;
    setRightPanel(filesSession, "explorer");
    setTreeOpen(filesSession, true);
    setExpanded(filesSession, true);
    return () => {
      // leaving the tab closes the Explorer; when the Explorer stopped filling the content first (Restore split, Back to transcript: it stays open beside the conversation) it is left as it is
      const st = getExplorerSession(filesSession);
      if (st.layout.open && isEffectivelyExpanded(st)) setRightPanel(filesSession, "none");
    };
  }, [filesSession]);
  // The tab IS the Explorer filling the content: once it has (the effect above opened it), closing it or going back to the transcript (the close button, ⌘E, Esc, the rail) puts the page on its
  // Conversation tab, whose bar holds the conversation's controls. Left on `files` the transcript would show without them, and pressing the active tab would do nothing.
  useEffect(() => {
    if (!filesSession || !slug) return;
    if (explorerFills) filled.current = true;
    else if (filled.current) {
      filled.current = false;
      setWmView({ page: "project", slug, tab: "conversation" });
    }
  }, [filesSession, slug, explorerFills, setWmView]);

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

  // Sessions (P5): what the tab's rows open. A terminal is today's terminal window, so it is selected as a window (the page keeps itself over the selection: `keepWmView`).
  const sessions = useMemo<SessionsActions | null>(() => {
    if (!slug) return null;
    const onSessions = (session?: SessionTarget): WmView => ({ page: "project", slug, tab: "sessions", ...(session ? { session } : {}) });
    return {
      openMain: () => void selectTab("conversation"),
      openChat: async (sessionId) => {
        try {
          const { own } = await openSessionWindow(slug, sessionId);
          setWmView(own ? { page: "project", slug, tab: "conversation" } : null);
        } catch (e) {
          pushAppToast({ tone: "error", message: openFailure(name, e) });
        }
      },
      openAgent: (key) => setWmView(onSessions({ kind: "agent", key })),
      openTerminal: async (tmuxSession, windowIndex) => {
        setWmView(onSessions({ kind: "terminal", tmuxSession, windowIndex }));
        try {
          await useStore.getState().activateWindow(tmuxSession, windowIndex);
        } catch (e) {
          setWmView(onSessions());
          pushAppToast({ tone: "error", message: openFailure("the terminal", e) });
        }
      },
      back: () => setWmView(onSessions()),
    };
  }, [slug, name, selectTab, pushAppToast, setWmView]);

  // a terminal that is gone (closed from outside) is not shown: back to the list
  const terminal = view?.session?.kind === "terminal" ? view.session : null;
  const terminalGone = useStore((s) => terminal != null && !s.projects.some((p) => p.tmuxSession === terminal.tmuxSession && p.windows.some((w) => w.index === terminal.windowIndex)));
  useEffect(() => {
    if (terminalGone && slug) setWmView({ page: "project", slug, tab: "sessions" });
  }, [terminalGone, slug, setWmView]);

  return { view, name, open, selectTab, busy, showWhere, sessions };
}

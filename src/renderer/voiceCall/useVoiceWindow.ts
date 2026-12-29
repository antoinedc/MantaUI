// The window as a voice call sees it (mounted once, by App): what is on screen goes to the box (`screen`), and the box's window commands open things through the functions the clicks use.

import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Screen } from "../../shared/voiceWire.mjs";
import { useOpenedProject } from "../shell/openProject";
import { tabNeedsWindow, type ProjectTab, type WmView } from "../shell/wmView";
import { useStore } from "../store";
import { needCards } from "../work/needsCards";
import { openNeedAction } from "../work/openNeed";
import { closeArtifactContext, closeArtifactRead } from "../work/artifactPanelStore";
import { closeDecisionContext } from "../work/decisionContextStore";
import { closeInlineHtml } from "../work/inlineHtmlStore";
import { closeJobPanel } from "../work/jobPanelStore";
import { closeArtifactPage, openArtifactPage, usePageRow } from "../work/pagePanelStore";
import { closeWorkItem } from "../work/taskPanelStore";
import { voiceText } from "./availability";
import { setScreen } from "./call";
import { getPageNotesOnScreen, noteScreen, setWindowHost, subscribePageNotes, type PageOnScreen, type Place } from "./windowCommands";

type Args = {
  wmView: WmView;
  setWmView: (v: WmView) => void;
  openWmPage: (v: WmView) => void;
  openProject: (slug: string, tab?: ProjectTab) => void;
  activeWindow: Place["window"];
  settingsOpen: boolean;
  /** Close App's own overlays (Settings, search, the drawer…). */
  clearOverlays: () => void;
};

export function useVoiceWindow(args: Args): void {
  const latest = useRef(args);
  latest.current = args;
  const page = usePageRow();
  const draftId = useStore((s) => s.activeDraftId ?? null);
  const opened = useOpenedProject();
  const onPage = useSyncExternalStore(subscribePageNotes, getPageNotesOnScreen);
  const { wmView, activeWindow, settingsOpen } = args;

  useEffect(() => {
    setWindowHost({
      openProject: (slug) => {
        useStore.setState({ activeDraftId: null });
        latest.current.openProject(slug);
      },
      openHome: () => latest.current.openWmPage({ page: "home" }),
      openPage: openArtifactPage,
      async showQuestion(key) {
        // the same cards and the same way there as Needs you on Home
        const { decisions, others } = needCards(await window.api.agentsNeedsYou(), Date.now(), "Manta");
        if (decisions.some((d) => d.key === key)) {
          latest.current.openWmPage({ page: "home" });
          return "card";
        }
        const other = others.find((o) => o.key === key);
        if (!other) throw new Error(voiceText().noQuestion);
        await openNeedAction(other.open, () => latest.current.openWmPage({ page: "team" }));
        const view = latest.current.wmView;
        if (view?.page === "project") latest.current.setWmView({ ...view, tab: "conversation" });
        return "chat";
      },
      async restore(to) {
        const a = latest.current;
        if (to.view === null) {
          if (to.window) await useStore.getState().activateWindow(to.window.tmuxSession, to.window.windowIndex);
          useStore.setState({ activeDraftId: to.draftId });
          a.setWmView(null);
        } else if (to.view.page === "project" && tabNeedsWindow(to.view.tab)) {
          useStore.setState({ activeDraftId: to.draftId });
          a.openProject(to.view.slug, to.view.tab);
        } else {
          useStore.setState({ activeDraftId: to.draftId });
          a.setWmView(to.view);
        }
        if (to.page) openArtifactPage(to.page);
      },
      clearOverlays() {
        latest.current.clearOverlays();
        closeArtifactPage();
        closeWorkItem();
        closeJobPanel();
        closeArtifactContext();
        closeArtifactRead();
        closeDecisionContext();
        closeInlineHtml();
      },
    });
    return () => setWindowHost(null);
  }, []);

  const tmux = activeWindow?.tmuxSession;
  const index = activeWindow?.windowIndex;
  useEffect(() => {
    noteScreen({ view: wmView, page, window: tmux !== undefined && index !== undefined ? { tmuxSession: tmux, windowIndex: index } : null, draftId });
    setScreen(screenOf(wmView, page, settingsOpen || draftId !== null, opened && opened.tmuxSession === tmux ? opened.slug : null, onPage));
  }, [wmView, page, tmux, index, draftId, settingsOpen, opened, onPage]);
}

/** The wire's `Screen`. `conversationProject`: the project of the conversation on screen when no project page says. */
export function screenOf(view: WmView, page: Place["page"], aside: boolean, conversationProject: string | null, onPage: PageOnScreen | null = null): Screen {
  if (page) {
    const shown = onPage?.shown;
    return { view: "page", project: page.project, page: { id: page.id, title: page.title, current: onPage?.current ?? null, notes: onPage?.notes ?? [], ...(shown ? { shown } : {}) } };
  }
  if (aside) return { view: "other", project: null, page: null };
  if (view === null) return { view: "conversation", project: conversationProject, page: null };
  if (view.page === "home") return { view: "home", project: null, page: null };
  if (view.page === "project") return { view: tabNeedsWindow(view.tab) ? "conversation" : "project", project: view.slug, page: null };
  return { view: "other", project: null, page: null };
}

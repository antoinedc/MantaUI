// What the new shell does with the box's pings (UI build plan row 24 and 25, P9) and with the presence beacon's project. App owns the views, so it hands over what a link needs; everything else is here,
// so App.tsx gains a few lines and not the logic.
//
//   route(payload)   one directive from the router: "suppress" (that project is on screen, window in front), "toast" (the window is in front: an in-app toast replaces the banner), "os" (the window is in the
//                    background: the caller shows the OS banner, as for every directive), or null (not one of the three pings: today's handling)
//   follow(payload)  a click on the OS banner of a ping: where it leads (true when it was one)
//   open(toast)      the toast's action
//
// The project on screen is also what the window tells main (`reportViewedProject`) for the presence beacon: only while the window is in front, so a window in the background is "not looking".

import { useCallback, useEffect, useState } from "react";
import type { DesktopNotifyPayload } from "../../shared/types";
import { getMantaPreload } from "../preloadAccess";
import { useStore } from "../store";
import { useOpenedProject } from "../shell/openProject";
import { openPing, type PingLinkDeps } from "./pingLink";
import { isPing, pingToastOf, pushPingToast, suppressedByProject, type PingToast } from "./pingToasts";

export type PingRoute = "suppress" | "toast" | "os";

/** Pure: which project is on screen. A project's own page (any tab) is it; with no page of the new shell over it, the conversation of the project last opened from here is it. */
export function shownProject({ pageSlug, conversationOnScreen, openedSlug, openedWindowShows }: { pageSlug: string | null; conversationOnScreen: boolean; openedSlug: string | null; openedWindowShows: boolean }): string | null {
  if (pageSlug) return pageSlug;
  return conversationOnScreen && openedWindowShows ? openedSlug : null;
}

/** Pure: what to do with one directive. */
export function routePing(payload: DesktopNotifyPayload, shown: string | null, windowFocused: boolean): PingRoute | null {
  if (!isPing(payload)) return null;
  if (suppressedByProject(payload, shown, windowFocused)) return "suppress";
  return windowFocused ? "toast" : "os";
}

const hasFocus = (): boolean => typeof document !== "undefined" && document.hasFocus();

/** Is the window in front? Follows focus, blur and the page being hidden. */
export function useWindowFocus(): boolean {
  const [focused, setFocused] = useState(hasFocus);
  useEffect(() => {
    const sync = () => setFocused(hasFocus() && document.visibilityState !== "hidden");
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return focused;
}

export function useWmPings({ wm, pageSlug, conversationOnScreen, links }: {
  wm: boolean;
  /** The project whose page is open (any tab), or null. */
  pageSlug: string | null;
  /** No full-pane page (Home, a project's page, Team, Schedules, Settings…) is over the conversation. */
  conversationOnScreen: boolean;
  links: Pick<PingLinkDeps, "goHome" | "openProject">;
}) {
  const pushAppToast = useStore((s) => s.pushAppToast);
  const activeProjectName = useStore((s) => s.activeProjectName);
  const activeWindow = useStore((s) => (s.activeProjectName ? s.activeWindowByProject[s.activeProjectName] : undefined));
  const opened = useOpenedProject();
  const focused = useWindowFocus();
  const shown = wm ? shownProject({ pageSlug, conversationOnScreen, openedSlug: opened?.slug ?? null, openedWindowShows: opened != null && opened.tmuxSession === activeProjectName && opened.windowIndex === activeWindow }) : null;

  // the presence beacon: the project in front, only while the window is
  const beacon = wm && focused ? shown : null;
  useEffect(() => {
    if (!wm) return;
    getMantaPreload()?.reportViewedProject?.(beacon);
    return () => getMantaPreload()?.reportViewedProject?.(null);
  }, [wm, beacon]);

  const { goHome, openProject } = links;
  const follow = useCallback(
    (target: PingToast["target"], project: string | null) => void openPing(target, project, { goHome, openProject, report: (message) => pushAppToast({ tone: "error", message }) }),
    [goHome, openProject, pushAppToast],
  );

  return {
    shown,
    route: useCallback(
      (payload: DesktopNotifyPayload): PingRoute | null => {
        if (!wm) return null;
        const r = routePing(payload, shown, hasFocus());
        if (r === "toast") {
          const t = pingToastOf(payload);
          if (t) pushPingToast(t);
        }
        return r;
      },
      [wm, shown],
    ),
    follow: useCallback(
      (payload: DesktopNotifyPayload): boolean => {
        if (!wm || !isPing(payload)) return false;
        follow(payload.target ?? null, payload.project ?? null);
        return true;
      },
      [wm, follow],
    ),
    open: useCallback((t: PingToast) => follow(t.target, t.project), [follow]),
  };
}

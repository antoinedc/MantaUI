// The window's ONE top bar on a project's Conversation and File explorer tabs.
//
// Those two tabs show today's chat panel and Explorer under the project's bar (`ProjectTopBar`), and each used to draw a header of its own under it: two bars. The project bar now has two empty
// slots, and the header that would have been the second bar draws its pieces INTO them (React portals, so the pieces keep their own state and handlers):
//   - `lead`: after "Projects / <project>", the session's title and its branch chip (the Explorer's folder);
//   - `controls`: after the tabs, the context meter, the explorer and side-panel toggles and the "…" menu (the Explorer's tree toggle, quick open, expand and close).
// App provides the host to the ACTIVE chat only; a chat anywhere else (Manta's, an agent's, a window opened from the sidebar) has no host and draws its own header as before. A host whose slots are not
// there yet (the bar mounts a commit later) is still a host: the header draws nothing rather than flash a second bar for one frame.
//
// `menu` is the narrow layout's ≡ for a chat that has no project bar: the session header carries it in its own bar, so the shell does not draw a thin bar of its own above it (`claim` says it does).

import { createContext, useContext } from "react";

export type WmBarTab = "conversation" | "files";

export interface WmBarHost {
  /** Which tab's header the slots are for: the chat's (conversation) or the Explorer's (files). */
  tab: WmBarTab;
  lead: HTMLElement | null;
  controls: HTMLElement | null;
}

const HostContext = createContext<WmBarHost | null>(null);
export const WmBarProvider = HostContext.Provider;

/** The host of the project bar this component sits under, or null when it draws its own header. */
export function useWmBarHost(): WmBarHost | null {
  return useContext(HostContext);
}

/** The slots a header of `tab` draws into: null when there is no project bar for it, or it is not mounted yet. */
export function useWmBarSlots(tab: WmBarTab): { lead: HTMLElement; controls: HTMLElement } | null {
  const host = useContext(HostContext);
  return host && host.tab === tab && host.lead && host.controls ? { lead: host.lead, controls: host.controls } : null;
}

export interface WmMenuHost {
  open: boolean;
  onOpen: () => void;
  /** The session header carries the ≡ (true) or stops carrying it (false). */
  claim: (carries: boolean) => void;
}

const MenuContext = createContext<WmMenuHost | null>(null);
export const WmMenuProvider = MenuContext.Provider;

/** Narrow layout only: the ≡ that opens the sidebar's drawer, for a header that has no project bar to hold it. */
export function useWmMenuHost(): WmMenuHost | null {
  return useContext(MenuContext);
}

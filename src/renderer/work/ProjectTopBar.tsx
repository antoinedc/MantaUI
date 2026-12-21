// The project page's top bar (UI build plan row 3, P2; mockup `#project .top`): "Projects / Envie" and the tabs Overview · Conversation · Artifacts · Sessions · File explorer. Conversation is today's chat
// panel and File explorer today's Explorer (App shows them; this bar only says which one). Artifacts (P3) is drawn where the box can list artifacts, Sessions (P5) where it can list the box's
// sessions and name the project's conversation.
//
// The tabs are a navigation, not a tablist: each one shows a different screen (the new Overview, today's chat panel, today's Explorer), and the `tabs` guide says "DO NOT use this or the
// WAI-ARIA tabs pattern for page navigation, even if it is intended to be presented as a tabbed interface". So they are buttons in a labelled `<nav>`, the one being shown marked with
// `aria-current="page"` (and, besides the colour, by its raised pill; in forced colours by an underline). That also needs no tab panel around the chat and the Explorer, which are not this
// file's. Under 760 px the breadcrumb collapses to the project and the buttons scroll sideways.
//
// ONE bar on the Conversation and File explorer tabs (`wmBarSlots.tsx`): the chat's header and the Explorer's draw their pieces into the two slots here (`leadRef`: after the project's name, the session's
// title and its branch; `controlsRef`: after the tabs, the meter, the toggles and the "…" menu), so no second bar sits under this one.
//
// The bar lies OVER the page (`data-overlay`: every tab but File explorer, wmGlass.css): the panel under it starts at the bar's top edge, its content scrolls under the bar, and the page's own glass (WmScroll,
// the conversation's) is what makes the content under the bar soft. File explorer keeps the bar above its panel.

import type { Ref } from "react";
import { WmNavButton } from "../shell/WmNarrow";
import type { ProjectTab } from "../shell/wmView";

export type { ProjectTab };

const TABS: Array<{ id: ProjectTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "conversation", label: "Conversation" },
  { id: "artifacts", label: "Artifacts" },
  { id: "sessions", label: "Sessions" },
  { id: "files", label: "File explorer" },
];

/** A tab is drawn only where its screen can read what it shows: Artifacts needs the box's artifact list (an older transport has none, and a tab to nothing is not drawn). */
const drawn = (id: ProjectTab): boolean => {
  if (id === "artifacts") return typeof window.api.artifactsAll === "function";
  if (id === "sessions") return typeof window.api.agentsTasks === "function" && typeof window.api.agentsOpenProjectChat === "function";
  return true;
};

export function ProjectTopBar({ name, tab, busy = null, onTab, onOpenMenu, menuOpen = false, leadRef, controlsRef }: {
  name: string;
  tab: ProjectTab;
  /** The tab being opened (Conversation and File explorer open the window first). */
  busy?: ProjectTab | null;
  onTab: (tab: ProjectTab) => void;
  /** The narrow layout's ≡ (the sidebar is behind it). */
  onOpenMenu?: () => void;
  menuOpen?: boolean;
  /** The slot after the project's name, for the title and branch of the conversation (or the Explorer's folder) under this bar. */
  leadRef?: Ref<HTMLSpanElement>;
  /** The slot after the tabs, for the controls of that conversation (or Explorer). */
  controlsRef?: Ref<HTMLSpanElement>;
}) {
  return (
    <div className="wm-top wm-top-project" data-testid="wm-project-bar" data-overlay={tab !== "files" ? "" : undefined}>
      <WmNavButton onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
      <div className="wm-top-lead">
        <span className="wm-crumb">Projects</span>
        <span className="wm-crumb" aria-hidden="true">
          /
        </span>
        <b>{name}</b>
        <span ref={leadRef} className="wm-bar-slot" data-testid="wm-bar-lead" />
      </div>
      <nav className="wm-seg" aria-label="Project view">
        {TABS.filter((t) => drawn(t.id)).map((t) => (
          <button key={t.id} type="button" aria-current={tab === t.id ? "page" : undefined} aria-busy={busy === t.id || undefined} disabled={busy != null && busy !== t.id} onClick={() => onTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>
      <span ref={controlsRef} className="wm-bar-slot" data-testid="wm-bar-controls" />
    </div>
  );
}

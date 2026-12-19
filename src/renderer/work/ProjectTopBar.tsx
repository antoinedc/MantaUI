// The project page's top bar (UI build plan row 3, P2; mockup `#project .top`): "Projects / Envie" and the tabs Overview · Conversation · Artifacts · File explorer. Conversation is today's chat
// panel and File explorer today's Explorer (App shows them; this bar only says which one). Artifacts (P3) is drawn where the box can list artifacts; Sessions is the tab of P5: not drawn until it exists.
//
// The three are a navigation, not a tablist: each one shows a different screen (the new Overview, today's chat panel, today's Explorer), and the `tabs` guide says "DO NOT use this or the
// WAI-ARIA tabs pattern for page navigation, even if it is intended to be presented as a tabbed interface". So they are buttons in a labelled `<nav>`, the one being shown marked with
// `aria-current="page"` (and, besides the colour, by its raised pill; in forced colours by an underline). That also needs no tab panel around the chat and the Explorer, which are not this
// file's. Under 760 px the breadcrumb collapses to the project and the buttons scroll sideways.

import { WmMenuButton } from "../shell/WmNarrow";
import type { ProjectTab } from "../shell/wmView";

export type { ProjectTab };

const TABS: Array<{ id: ProjectTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "conversation", label: "Conversation" },
  { id: "artifacts", label: "Artifacts" },
  { id: "files", label: "File explorer" },
];

/** A tab is drawn only where its screen can read what it shows: Artifacts needs the box's artifact list (an older transport has none, and a tab to nothing is not drawn). */
const drawn = (id: ProjectTab): boolean => id !== "artifacts" || typeof window.api.artifactsAll === "function";

export function ProjectTopBar({ name, tab, busy = null, onTab, onOpenMenu, menuOpen = false }: {
  name: string;
  tab: ProjectTab;
  /** The tab being opened (Conversation and File explorer open the window first). */
  busy?: ProjectTab | null;
  onTab: (tab: ProjectTab) => void;
  /** The narrow layout's ≡ (the sidebar is behind it). */
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  return (
    <div className="wm-top wm-top-project" data-testid="wm-project-bar">
      {onOpenMenu && <WmMenuButton open={menuOpen} onOpen={onOpenMenu} />}
      <span className="wm-crumb">Projects</span>
      <span className="wm-crumb" aria-hidden="true">
        /
      </span>
      <b>{name}</b>
      <nav className="wm-seg" aria-label="Project view">
        {TABS.filter((t) => drawn(t.id)).map((t) => (
          <button key={t.id} type="button" aria-current={tab === t.id ? "page" : undefined} aria-busy={busy === t.id || undefined} disabled={busy != null && busy !== t.id} onClick={() => onTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>
    </div>
  );
}

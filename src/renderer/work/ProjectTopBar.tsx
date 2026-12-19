// The project page's top bar (UI build plan row 3, P2; mockup `#project .top`): "Projects / Envie" and the tabs Overview · Conversation · File explorer. Conversation is today's chat
// panel and File explorer today's Explorer (App shows them; this bar only says which one). Artifacts and Sessions are the tabs of P3 and P5: not drawn until they exist.
//
// The tabs are a native tablist of buttons (`role=tablist`/`tab`, `aria-selected`; guide `tabs`): the selected one is marked by its raised pill and a bolder name, and in forced colours by an
// underline. Choosing a tab has a cost (Conversation opens the project's window), so arrows move focus and Enter / Space choose ("selection by activation"); focus enters the selected tab.
// Under 760 px the breadcrumb collapses to the project and the tabs scroll sideways.

import { useRef, type KeyboardEvent } from "react";
import { WmMenuButton } from "../shell/WmNarrow";
import type { ProjectTab } from "../shell/wmView";

export type { ProjectTab };

const TABS: Array<{ id: ProjectTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "conversation", label: "Conversation" },
  { id: "files", label: "File explorer" },
];

export const tabDomId = (tab: ProjectTab): string => `wm-tab-${tab}`;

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
  const list = useRef<HTMLDivElement>(null);

  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const tabs = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])];
    const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const to = e.key === "ArrowRight" ? (at + 1) % tabs.length : e.key === "ArrowLeft" ? (at - 1 + tabs.length) % tabs.length : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    tabs[to].focus();
  };

  return (
    <div className="wm-top wm-top-project" data-testid="wm-project-bar">
      {onOpenMenu && <WmMenuButton open={menuOpen} onOpen={onOpenMenu} />}
      <span className="wm-crumb">Projects</span>
      <span className="wm-crumb" aria-hidden="true">
        /
      </span>
      <b>{name}</b>
      <div ref={list} className="wm-seg" role="tablist" aria-label="Project view" onKeyDown={key}>
        {TABS.map((t) => (
          <button key={t.id} id={tabDomId(t.id)} type="button" role="tab" aria-selected={tab === t.id} aria-busy={busy === t.id || undefined} tabIndex={tab === t.id ? 0 : -1} disabled={busy != null && busy !== t.id} onClick={() => onTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
    </div>
  );
}

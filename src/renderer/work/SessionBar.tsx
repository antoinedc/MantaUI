// The top bar of a session opened from the Sessions tab (UI build plan rows 13–14, P5; mockup `#session .top`, `#term .top`): "Envie · Sessions / #210 build · dev" (the first part goes back to the
// tab) and the buttons at the right. The agent session's are Task #n, Terminal and Stop; the terminal's are Chat and Close. A button is drawn only where it can do its work.

import type { ReactNode } from "react";
import { WmNavButton } from "../shell/WmNarrow";

export function SessionBar({ project, crumb, title, subtitle, onBack, onOpenMenu, menuOpen = false, children }: {
  project: string;
  /** What the first part says where the session was reached from somewhere else (a routine run's report page): its words replace "<project> · Sessions". */
  crumb?: string;
  title: ReactNode;
  /** After the title, muted ("· ~/projects/envie"). */
  subtitle?: ReactNode;
  /** Back to the project's Sessions tab. */
  onBack: () => void;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="wm-top wm-top-session" data-testid="wm-session-bar">
      <WmNavButton onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
      <nav aria-label="Breadcrumbs" className="wm-trail">
        <ol>
          <li>
            <button type="button" className="wm-crumb-btn" onClick={onBack}>
              {crumb ?? `${project} · Sessions`}
            </button>
          </li>
          <li>
            <b className="wm-top-title" aria-current="page">
              {title}
            </b>
          </li>
        </ol>
      </nav>
      {subtitle ? <span className="wm-top-sub">{subtitle}</span> : null}
      <div className="wm-top-acts">{children}</div>
    </div>
  );
}

// A workspace's one row in the sidebar's Projects list (live feedback, phase 3; docs/screens/consolidated-work/mockup-r4.html `renderSb`): the status dot and the
// workspace's name, never a chat title. A press opens the workspace's one conversation. It is a native button, like the Needs you / Fleet / agent rows; the
// selected one carries `aria-current="page"`. Rename (double-click the name, F2) and close (the hover ✕, ⌘⌫) are the workspace actions that used to sit on the
// group header, with the same confirmation.
//
// The ✕ is a sibling of the button, never inside it (a button may not hold a button). While the name is being renamed the row is a plain box holding the input.

import type { ReactNode } from "react";
import { X } from "lucide-react";
import { ROW_CLASS } from "./AgentsSection";
import { IconButton } from "./IconButton";
import { MarqueeLabel } from "./MarqueeLabel";
import { NAME_MARQUEE, NAME_MARQUEE_SELECTED, ROW_SELECTED, SessionDot, type SessionStatus } from "./SessionRow";

export function WorkspaceRow({
  name,
  dot,
  dotTitle,
  selected,
  focused,
  opening,
  renameInput,
  onOpen,
  onRename,
  onClose,
}: {
  name: string;
  dot: SessionStatus;
  dotTitle: string;
  selected: boolean;
  /** The row that holds the rail's roving tab stop. */
  focused: boolean;
  /** The conversation's window is being made by the box: a second press is ignored until it answers. */
  opening: boolean;
  /** Set while the name is being renamed: the input that replaces the name. */
  renameInput: ReactNode | null;
  onOpen: () => void;
  onRename: () => void;
  onClose: () => void;
}) {
  const chrome = `${ROW_CLASS} ${selected ? ROW_SELECTED : ""}`;
  if (renameInput) {
    return (
      <div data-testid="workspace-row" data-workspace={name} className={chrome}>
        <SessionDot status={dot} title={dotTitle} />
        {renameInput}
      </div>
    );
  }
  return (
    <div className="group relative" data-testid="workspace-row" data-workspace={name} aria-busy={opening || undefined}>
      <button
        type="button"
        data-rail-row=""
        data-nav-row=""
        aria-current={selected ? "page" : undefined}
        aria-disabled={opening || undefined}
        tabIndex={focused ? 0 : -1}
        title={opening ? "Opening…" : "Double-click to rename"}
        onClick={opening ? undefined : onOpen}
        className={`${chrome}${opening ? " opacity-60" : ""}`}
      >
        <SessionDot status={dot} title={dotTitle} />
        <MarqueeLabel className={selected ? NAME_MARQUEE_SELECTED : NAME_MARQUEE}>
          <span
            data-testid="workspace-name"
            onDoubleClick={(e) => {
              e.stopPropagation();
              onRename();
            }}
          >
            {name}
          </span>
        </MarqueeLabel>
        <span className="sr-only">{`, ${dotTitle.toLowerCase()}`}</span>
      </button>
      <span className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
        <IconButton icon={<X />} label={`Close ${name}`} onClick={onClose} />
      </span>
    </div>
  );
}

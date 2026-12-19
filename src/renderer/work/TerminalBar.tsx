// The terminal view's top bar (UI build plan row 14, P5; mockup `#term .top`): "Envie · Sessions / zsh · ~/projects/envie" and Chat and Close. The terminal itself is today's, at full height
// under it (App keeps it mounted); only this bar is new. Chat is the project's conversation. Close leaves the terminal view for the Sessions tab: the terminal window itself stays open (it is
// listed under Terminals), as a window does when you move to another.

import { Button } from "../Button";
import { useStore } from "../store";
import { SessionBar } from "./SessionBar";

export function TerminalBar({ project, tmuxSession, windowIndex, onChat, onClose, onOpenMenu, menuOpen }: {
  project: string;
  tmuxSession: string;
  windowIndex: number;
  onChat: () => void;
  onClose: () => void;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const win = useStore((s) => s.projects.find((p) => p.tmuxSession === tmuxSession)?.windows.find((w) => w.index === windowIndex) ?? null);
  return (
    <SessionBar project={project} title={win?.name || "Terminal"} subtitle={win?.paneCurrentPath ? `· ${win.paneCurrentPath}` : undefined} onBack={onClose} onOpenMenu={onOpenMenu} menuOpen={menuOpen}>
      <Button tone="ghost" onClick={onChat}>
        Chat
      </Button>
      <Button tone="ghost" onClick={onClose}>
        Close
      </Button>
    </SessionBar>
  );
}

// What the main area shows for a window with no conversation (a terminal; spec 2026-12-23, AC-2.5). The app never lists or selects one, so this is for a window reached anyway. No terminal is started.

import { useEffect, useState } from "react";
import { MantaLoader } from "./MantaLoader";

/** A conversation just created can be listed for a moment before its id is (AC-2.6): the loading state shows that long before the sentence does. */
export const NO_CONVERSATION_GRACE_MS = 5000;

/** The command that attaches to one window over SSH, quoted for a POSIX shell. */
export const attachCommand = (tmuxSession: string, windowIndex: number): string =>
  `tmux attach -t '=${tmuxSession.replace(/'/g, `'\\''`)}:${windowIndex}'`;

export function NoConversationNotice({ tmuxSession, windowIndex }: { tmuxSession: string; windowIndex: number }) {
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), NO_CONVERSATION_GRACE_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="h-full w-full flex flex-col items-center justify-center gap-3 p-6 text-center">
      {waited ? (
        <>
          <p className="text-body text-text-muted max-w-md">
            Manta no longer opens terminals. This one is still running on your server. To use it, connect over SSH and run:
          </p>
          <code className="select-text font-mono text-meta text-text break-all">{attachCommand(tmuxSession, windowIndex)}</code>
        </>
      ) : (
        <MantaLoader />
      )}
    </div>
  );
}

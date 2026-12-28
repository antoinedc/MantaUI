// "Show where it started" in the conversation (UI build plan row 15, A6.3). The task panel selects the window the task came from and publishes the message (`showWhere.ts`); this is the
// conversation's half: once its panel is the one on screen and holds the message, scroll to it and ring it for 2.4 s. A message the loaded part of the conversation does not hold is said so,
// never a silent no-op. The scroll and the ring are the same machinery the ⌘F jump uses (`jumpToMessage`, `flashMessageRow`), with the work-modes look.

import { useEffect, useRef } from "react";
import { flashMessageRow } from "../messageFlash";
import { useShowWhere } from "./showWhere";

export const SHOW_WHERE_MS = 2400;
export const SHOW_WHERE_CLASS = "wm-message-hl";
/** Lets the panel that was just selected paint, so the scroll is made against a laid-out list (the ⌘F and routine-status jumps wait the same). */
const SETTLE_MS = 150;

/** The newest request already shown. The request outlives the panel that showed it (showWhere.ts keeps it), so a panel mounted later must not show it again. */
let handledSeq = 0;

export type JumpToMessage = (messageId: string) => { rowId: string; revealed: boolean } | null;

export function useShowWhereScroll({ sessionIds, loaded, active, jump, load, onMissing }: {
  /** Every session of the conversation on screen, comma-separated: after a handoff a task may have started in an earlier one. */
  sessionIds: string;
  /** The transcript has been read (a list, however short). */
  loaded: boolean;
  /** This panel is the one on screen. */
  active: boolean;
  /** Scrolls the transcript to the message and answers the row that draws it; null when the loaded part does not hold it. */
  jump: JumpToMessage;
  /** Reads earlier parts of the conversation until the message is loaded; false when it can't be. */
  load: (messageId: string) => Promise<boolean>;
  /** The message is not in the loaded part of the conversation. */
  onMissing: () => void;
}): void {
  const target = useShowWhere(sessionIds);
  const cancelFlash = useRef<(() => void) | null>(null);
  // the latest callbacks without restarting the wait on every render of the panel
  const latest = useRef({ jump, load, onMissing });
  latest.current = { jump, load, onMissing };

  useEffect(() => {
    if (!target || target.seq <= handledSeq || !loaded || !active) return;
    const t = setTimeout(async () => {
      handledSeq = target.seq;
      let jumped = latest.current.jump(target.messageId);
      if (!jumped && (await latest.current.load(target.messageId))) {
        await new Promise((r) => setTimeout(r, SETTLE_MS)); // the added rows have to be drawn first
        jumped = latest.current.jump(target.messageId);
      }
      if (!jumped) {
        latest.current.onMissing();
        return;
      }
      cancelFlash.current?.();
      cancelFlash.current = flashMessageRow(jumped.rowId, document, undefined, { afterRender: jumped.revealed, className: SHOW_WHERE_CLASS, durationMs: SHOW_WHERE_MS });
    }, SETTLE_MS);
    return () => clearTimeout(t);
  }, [target, loaded, active]);

  useEffect(() => () => cancelFlash.current?.(), []);
}

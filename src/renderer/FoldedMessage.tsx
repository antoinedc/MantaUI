// A long message the user sent: its first four lines, the fade and "Show more"; opened, "Show less". Folded by default.
// The whole text stays in the page (copying and the search highlight need it); only the box around it is cut.

import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CLAMP_FADE, ClampToggle } from "./ClampedMarkdown";
import { SENT_MESSAGE_FOLD_LINES, exceedsFold } from "./chatUtils";
import { FOLD_CLIP_ATTR, FOLD_REVEAL_EVENT, revealIfFolded } from "./foldReveal";
import { setGroupExpanded, useGroupExpanded } from "./toolGroupExpansion";

/** The transcript's scroller and follow state, so that opening or closing a message keeps the reader's place. */
export type FoldScroll = {
  scrollerElRef: React.MutableRefObject<HTMLElement | null>;
  followingRef: React.MutableRefObject<boolean>;
  onFollowingChange: (following: boolean) => void;
};
export const FoldScrollContext = createContext<FoldScroll | null>(null);

/** Air left above a message brought back into view. */
const TOP_GAP_PX = 12;

export const FoldedMessage = memo(function FoldedMessage({ messageId, children }: { messageId: string; children: ReactNode }) {
  const scroll = useContext(FoldScrollContext);
  // Which messages are open lives outside the row: Virtuoso unmounts a row scrolled away.
  const key = `sent:${messageId}`;
  const [expanded] = useGroupExpanded(key);
  // null until the text has been laid out (a hidden panel has no layout): cut, but no toggle yet.
  const [long, setLong] = useState<boolean | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const closedRef = useRef(false);

  useLayoutEffect(() => {
    const text = textRef.current!;
    const measure = () => {
      const height = text.offsetHeight;
      if (height > 0) setLong(exceedsFold(height, parseFloat(getComputedStyle(text).lineHeight)));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, []);

  // After closing: if the top of the message is above the view, bring it back.
  useLayoutEffect(() => {
    if (expanded || !closedRef.current) return;
    closedRef.current = false;
    const root = rootRef.current!;
    const scroller = scroll?.scrollerElRef.current;
    if (!scroll || !scroller) return;
    const above = scroller.getBoundingClientRect().top + TOP_GAP_PX - root.getBoundingClientRect().top;
    if (above > TOP_GAP_PX) {
      scroll.onFollowingChange(false);
      scroller.scrollTop -= above;
    }
  }, [expanded, scroll]);

  // Opening is reading: a transcript still pinned to the bottom would follow the growth and push the top of the message out of view.
  const open = useCallback(() => {
    if (scroll?.followingRef.current) scroll.onFollowingChange(false);
    setGroupExpanded(key, true);
  }, [key, scroll]);

  useEffect(() => {
    const clip = clipRef.current!;
    clip.addEventListener(FOLD_REVEAL_EVENT, open);
    return () => clip.removeEventListener(FOLD_REVEAL_EVENT, open);
  }, [open]);

  const toggle = () => {
    if (!expanded) return open();
    closedRef.current = true;
    setGroupExpanded(key, false);
  };

  const folded = !expanded && long !== false;
  return (
    <div ref={rootRef}>
      <div
        ref={clipRef}
        {...{ [FOLD_CLIP_ATTR]: folded ? "" : undefined }}
        // `clip`, not `hidden`: focusing something below the cut must not scroll the hidden lines into the box.
        className={folded ? "overflow-clip" : undefined}
        style={folded ? { maxHeight: `${SENT_MESSAGE_FOLD_LINES}lh`, ...(long ? CLAMP_FADE : {}) } : undefined}
        onFocus={(e) => revealIfFolded(e.target)}
        data-testid="sent-message-text"
      >
        <div ref={textRef}>{children}</div>
      </div>
      {long !== null && (long || expanded) && <ClampToggle expanded={expanded} onClick={toggle} testId="sent-message-toggle" />}
    </div>
  );
});

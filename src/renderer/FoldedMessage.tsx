// A long message the user sent: its first four lines, the fade and "Show more"; opened, "Show less". Folded by default.
// The whole text stays in the page (copying and the search highlight need it); only the box around it is cut.

import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { VirtuosoHandle } from "react-virtuoso";
import { CLAMP_FADE, ClampToggle } from "./ClampedMarkdown";
import { SENT_MESSAGE_FOLD_LINES, exceedsFold } from "./chatUtils";
import { FOLD_CLIP_ATTR, FOLD_REVEAL_EVENT, isBelowCut } from "./foldReveal";
import { setGroupExpanded, useGroupExpanded } from "./toolGroupExpansion";

/** The transcript's list, scroller and follow state, so that opening or closing a message keeps the reader's place. */
export type FoldScroll = {
  virtuosoRef: React.RefObject<VirtuosoHandle>;
  scrollerElRef: React.MutableRefObject<HTMLElement | null>;
  followingRef: React.MutableRefObject<boolean>;
  onFollowingChange: (following: boolean) => void;
};
export const FoldScrollContext = createContext<FoldScroll | null>(null);

/** Air left above a message brought back into view. */
const TOP_GAP_PX = 12;

/**
 * Put `el`, a point of a message that just changed size, `gap` px under the top of the view. The list is asked to do it: it "corrects" the
 * position for any row that changes size after an upward scroll (overshooting, or recycling the row), except while a scroll of its own runs.
 */
function scrollInList(scroll: FoldScroll, el: Element, gap: number): void {
  const item = el.closest("[data-index]");
  if (!item) return;
  const offset = el.getBoundingClientRect().top - item.getBoundingClientRect().top - gap;
  scroll.virtuosoRef.current?.scrollToIndex({ index: Number(item.getAttribute("data-index")), align: "start", offset });
}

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

  // Closing with the top of the message above the view brings the top back.
  const toggle = () => {
    if (!expanded) return open();
    const row = rootRef.current!.closest("[data-message-id]")!;
    const scroller = scroll?.scrollerElRef.current;
    const above = scroller ? scroller.getBoundingClientRect().top - row.getBoundingClientRect().top : 0;
    flushSync(() => setGroupExpanded(key, false));
    if (scroll && above > 0) {
      scroll.onFollowingChange(false);
      scrollInList(scroll, row, TOP_GAP_PX);
    }
  };

  // Something below the cut took focus: open at once. The browser has already scrolled towards it, and the list, which still holds the folded
  // height, would recycle the row there and drop the focus. So first the message's top, where the row stays; once it is measured, the target.
  const revealFocused = (target: Element) => {
    if (!isBelowCut(target)) return;
    flushSync(open);
    const view = scroll?.scrollerElRef.current;
    if (!scroll || !view) return;
    scrollInList(scroll, rootRef.current!.closest("[data-message-id]")!, TOP_GAP_PX);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (target.getBoundingClientRect().bottom > view.getBoundingClientRect().bottom) scrollInList(scroll, target, view.clientHeight / 2);
      }),
    );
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
        onFocus={(e) => revealFocused(e.target)}
        data-testid="sent-message-text"
      >
        <div ref={textRef}>{children}</div>
      </div>
      {long !== null && (long || expanded) && <ClampToggle expanded={expanded} onClick={toggle} testId="sent-message-toggle" />}
    </div>
  );
});

// ===== Something hidden in a folded message asks it to open =====
//
// The folded box (FoldedMessage) listens for this event; a search jump (messageFlash) and keyboard focus send it.

export const FOLD_REVEAL_EVENT = "manta-fold-reveal";
export const FOLD_CLIP_ATTR = "data-fold-clip";

/** Frames the scroller must stand still to count as arrived, and the longest we wait for that. */
const SETTLED_FRAMES = 6;
const SETTLE_LIMIT_MS = 1500;

/** `target` (a search match, a focused link) sits below the cut of a folded message: ask that message to open. */
export function revealIfFolded(target: Range | Element): void {
  const node = target instanceof Range ? target.startContainer.parentElement : target;
  const clip = node?.closest(`[${FOLD_CLIP_ATTR}]`);
  if (!clip) return;
  if (target.getBoundingClientRect().top < clip.getBoundingClientRect().bottom - 1) return;
  const open = () => clip.dispatchEvent(new CustomEvent(FOLD_REVEAL_EVENT));
  const scroller = clip.closest(".manta-transcript");
  if (!scroller) {
    open();
    return;
  }
  // A jump is usually still scrolling when the row appears, and a row that grows above the view mid-scroll makes the list correct its position
  // and abandon the jump. Open it once the list has arrived, then bring the target itself into view (the message may be taller than the view).
  const started = performance.now();
  let last = scroller.scrollTop;
  let still = 0;
  const wait = () => {
    if (!clip.isConnected) return;
    const view = scroller.getBoundingClientRect();
    const box = clip.getBoundingClientRect();
    still = scroller.scrollTop === last ? still + 1 : 0;
    last = scroller.scrollTop;
    const arrived = still >= SETTLED_FRAMES && box.bottom > view.top && box.top < view.bottom;
    if (!arrived && performance.now() - started < SETTLE_LIMIT_MS) {
      requestAnimationFrame(wait);
      return;
    }
    open();
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const now = scroller.getBoundingClientRect();
        const at = target.getBoundingClientRect();
        if (at.top < now.top || at.bottom > now.bottom) scroller.scrollTop += at.top - now.top - now.height / 2;
      }),
    );
  };
  requestAnimationFrame(wait);
}

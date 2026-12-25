// ===== Something hidden in a folded message asks it to open =====
//
// The folded box (FoldedMessage) listens for this event; a search jump (messageFlash) sends it. Keyboard focus is handled by the box itself.

export const FOLD_REVEAL_EVENT = "manta-fold-reveal";
export const FOLD_CLIP_ATTR = "data-fold-clip";

/** Frames the scroller must stand still to count as arrived, and the longest we wait for that. */
const SETTLED_FRAMES = 6;
const SETTLE_LIMIT_MS = 1500;

/** The cut box of the folded message hiding `target` below its cut, or null when `target` is not hidden that way. */
function hidingClip(target: Range | Element): Element | null {
  const node = target instanceof Range ? target.startContainer.parentElement : target;
  const clip = node?.closest(`[${FOLD_CLIP_ATTR}]`);
  if (!clip || target.getBoundingClientRect().top < clip.getBoundingClientRect().bottom - 1) return null;
  return clip;
}

/** Where `target` sits inside a handoff row's message and can't be seen there: the row is closed, or the message is scrolled past it. */
function hidingHandoff(target: Range): { row: HTMLDetailsElement; box: HTMLElement } | null {
  const box = target.startContainer.parentElement?.closest<HTMLElement>("[data-handoff-message]");
  const row = box?.closest("details");
  if (!box || !row) return null;
  if (row.open) {
    const at = target.getBoundingClientRect?.();
    const view = box.getBoundingClientRect();
    if (!at || (at.top >= view.top && at.bottom <= view.bottom)) return null;
  }
  return { row, box };
}

export const isBelowCut = (target: Element): boolean => hidingClip(target) !== null;

/** A search match below the cut of a folded message: ask that message to open and bring the match into view. Nothing happens once `signal` is aborted. */
export function revealIfFolded(target: Range, signal: AbortSignal): void {
  const handoff = hidingHandoff(target);
  const clip = handoff?.row ?? hidingClip(target);
  if (!clip || signal.aborted) return;
  const open = () => {
    if (!handoff) clip.dispatchEvent(new CustomEvent(FOLD_REVEAL_EVENT));
    else handoff.row.open = true; // the row's own toggle handler records it
  };
  const scroller = clip.closest(".manta-transcript");
  if (!scroller) {
    open();
    return;
  }
  const frame = (run: () => void) =>
    requestAnimationFrame(() => {
      if (!signal.aborted && clip.isConnected) run();
    });
  // A jump is usually still scrolling when the row appears, and a row that grows above the view mid-scroll makes the list correct its position
  // and abandon the jump. Open it once the list has arrived, then bring the target itself into view (the message may be taller than the view).
  const started = performance.now();
  let last = scroller.scrollTop;
  let still = 0;
  const wait = () => {
    const view = scroller.getBoundingClientRect();
    const box = clip.getBoundingClientRect();
    still = scroller.scrollTop === last ? still + 1 : 0;
    last = scroller.scrollTop;
    const arrived = still >= SETTLED_FRAMES && box.bottom > view.top && box.top < view.bottom;
    if (!arrived && performance.now() - started < SETTLE_LIMIT_MS) {
      frame(wait);
      return;
    }
    open();
    frame(() =>
      frame(() => {
        // the handoff message scrolls on its own: bring the match to its middle first
        if (handoff) handoff.box.scrollTop += target.getBoundingClientRect().top - handoff.box.getBoundingClientRect().top - handoff.box.clientHeight / 2;
        const now = scroller.getBoundingClientRect();
        const at = target.getBoundingClientRect();
        if (at.top < now.top || at.bottom > now.bottom) scroller.scrollTop += at.top - now.top - now.height / 2;
      }),
    );
  };
  frame(wait);
}

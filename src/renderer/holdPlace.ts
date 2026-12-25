// Holds the reader's place through a "Load earlier messages" press. Virtuoso sizes the rows added above from an estimate
// (its first measured row, here often the thin handoff line) and doesn't always correct it, so the rows on screen slide.
// Take the place at the press; once the new rows are in, `keep` puts the same row back where it was.

/** How many frames the place is re-applied while the added rows are measured. */
const FRAMES = 30;
const READER_INPUT = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

export type HeldPlace = {
  keep: () => void;
  release: () => void;
};

export function holdPlace(scroller: HTMLElement | null): HeldPlace | null {
  if (!scroller) return null;
  const top = scroller.getBoundingClientRect().top;
  const row = [...scroller.querySelectorAll<HTMLElement>("[data-message-id]")].find((r) => r.getBoundingClientRect().bottom > top);
  if (!row) return null;
  const id = row.dataset.messageId!;
  const at = row.getBoundingClientRect().top;
  let frame = 0;
  let released = false;
  // The reader moving by themselves always wins.
  const release = () => {
    released = true;
    cancelAnimationFrame(frame);
    for (const type of READER_INPUT) scroller.removeEventListener(type, release);
  };
  for (const type of READER_INPUT) scroller.addEventListener(type, release, { passive: true });
  const keep = () => {
    let left = FRAMES;
    const step = () => {
      if (released) return;
      const now = scroller.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
      const moved = now ? now.getBoundingClientRect().top - at : 0;
      if (Math.abs(moved) >= 1) scroller.scrollTop += moved;
      if (--left > 0) frame = requestAnimationFrame(step);
      else release();
    };
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(step);
  };
  return { keep, release };
}

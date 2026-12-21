// The part of a conversation's panel a reader can see: the transcript fills the whole panel and runs under the header (or the project's bar) and under the composer (wmGlass.css), so Virtuoso's idea of
// "the middle of the viewport" is the middle of the panel, and a target centred there can sit behind the composer. These are the heights that cover it, and the offset that moves a centred target to the
// middle of what is left. (CSS scroll padding does not reach an explicit scroll offset Virtuoso computes.)

const px = (v: string): number => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

/** How much of the top and the bottom of the transcript's panel is covered: the larger of the project bar's height (`--wm-under`) and the header's measured one (`--wm-top-h`), and the composer's (`--wm-dock-h`). */
export function coveredInsets(scroller: HTMLElement | null): { top: number; bottom: number } {
  const panel = scroller?.closest<HTMLElement>(".manta-chat-panel");
  if (!panel) return { top: 0, bottom: 0 };
  return {
    top: Math.max(px(getComputedStyle(panel).getPropertyValue("--wm-under")), px(panel.style.getPropertyValue("--wm-top-h"))),
    bottom: px(panel.style.getPropertyValue("--wm-dock-h")),
  };
}

/** Virtuoso's `scrollToIndex` offset (added to the scroll position) that puts a target centred in the panel at the middle of the visible area instead: half of what covers the bottom less half of what covers the top. */
export function centreOffset(scroller: HTMLElement | null): number {
  const { top, bottom } = coveredInsets(scroller);
  return (bottom - top) / 2;
}

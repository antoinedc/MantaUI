import { planHighlightRanges } from "./chatUtils";
import { revealIfFolded } from "./foldReveal";

export const FLASH_MS = 1200;
const FLASH_CLASS = "manta-message-flash";
export const FLASH_WAIT_MS = 2000;
export const FLASH_POLL_MS = 50;

export const SEARCH_HIGHLIGHT_NAME = "manta-search-hit";

/** The keys that scroll a list. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** Abort `controller` as soon as the reader scrolls the transcript (wheel, touch, scrollbar, keys). Aborting it removes the listeners. */
function abortOnReaderScroll(controller: AbortController): void {
  const listen = { capture: true, passive: true, signal: controller.signal };
  // any press in the list, the scrollbar included
  for (const type of ["wheel", "touchstart", "pointerdown"] as const) {
    window.addEventListener(type, (e) => (e.target as Element).closest?.(".manta-transcript") && controller.abort(), listen);
  }
  // keys scroll the list without the focus being inside it; keys typed in a field do not
  window.addEventListener("keydown", (e) => SCROLL_KEYS.has(e.key) && !(e.target as Element).closest?.("input, textarea, [contenteditable]") && controller.abort(), listen);
}

/**
 * Paint `query` inside `el` using the CSS Custom Highlight API, and return a
 * function that clears it. A first match hidden in a folded message unfolds it,
 * unless `signal` is aborted first.
 * Paints nothing (returning a no-op cleaner) when the browser has no Custom
 * Highlight API, or when there is nothing to match.
 */
export function highlightMatchesIn(el: Element, query: string, signal = new AbortController().signal): () => void {
  const noop = () => {};
  if (!query || query.trim().length === 0) return noop;
  // A handoff row's line ("Show message") is not the message: a hit is looked for in the message it opens.
  el = el.querySelector("[data-handoff-message]") ?? el;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  const lengths: number[] = [];
  let text = "";
  let n: Node | null;
  while ((n = walker.nextNode())) {
    const t = n as Text;
    nodes.push(t);
    lengths.push(t.data.length);
    text += t.data;
  }
  const planned = planHighlightRanges(lengths, text, query);
  if (planned.length === 0) return noop;
  const ranges = planned.map((r) => {
    const range = document.createRange();
    range.setStart(nodes[r.startNode], r.startOffset);
    range.setEnd(nodes[r.endNode], r.endOffset);
    return range;
  });
  revealIfFolded(ranges[0], signal);
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return noop;
  // `Highlight` is non-standard-ish (Chromium). Match the runtime we feature-
  // detect for: only register when the constructor is present too.
  const Hl = (globalThis as { Highlight?: unknown }).Highlight as
    | (new (...ranges: Range[]) => Highlight)
    | undefined;
  if (typeof Hl !== "function") return noop;
  CSS.highlights.set(SEARCH_HIGHLIGHT_NAME, new Hl(...ranges));
  return () => {
    CSS.highlights.delete(SEARCH_HIGHLIGHT_NAME);
  };
}

/**
 * Flash the transcript row for `messageId` once it exists in the DOM.
 *
 * The transcript is virtualised and scrolled smoothly, so the target row is
 * typically NOT mounted when the jump is requested — it appears some frames
 * later as the scroll arrives. We therefore poll for it (immediately, then
 * every FLASH_POLL_MS) and give up after FLASH_WAIT_MS so a messageId that
 * never renders cannot leave a timer running forever.
 *
 * Returns a cancel function; calling it stops any pending wait and removes the
 * class if it was already applied. Calling flashMessageRow again for a
 * different row does NOT cancel a previous one — callers that need that must
 * hold the returned canceller (ChatPanel does).
 */
export function flashMessageRow(
  messageId: string,
  root: ParentNode = document,
  query?: string,
  /**
   * `afterRender`: the caller just changed what is drawn (opened a folded block), so look for the row once React has had a turn to draw it.
   * `className` / `durationMs`: another look and length (work modes' "Show where it started": a ring for 2.4 s). The default is the 1.2 s flash.
   */
  opts: { afterRender?: boolean; className?: string; durationMs?: number } = {},
): () => void {
  const flashClass = opts.className ?? FLASH_CLASS;
  let cancelled = false;
  let removeTimer: number | null = null;
  let pollTimer: number | null = null;
  let clearHighlight: (() => void) | null = null;
  // A fold still waiting to open is called off by cancelling the flash or by the reader scrolling; the flash's own expiry does not do it.
  const reveal = new AbortController();
  if (query) abortOnReaderScroll(reveal);
  const deadline = Date.now() + FLASH_WAIT_MS;
  // Escape with CSS.escape where available (Chromium); jsdom ships no CSS.escape,
  // so fall back to the raw id there. Message ids are opaque strings from
  // opencode; today they are selector-safe either way.
  const escapedId =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(messageId)
      : messageId;
  const selector = `[data-message-id="${escapedId}"]`;
  // A block that stands for its first message carries that message's id, and the row drawn inside it carries the same one: the INNERMOST element
  // is the message itself (a closed block has only the outer one, and that is what flashes then).
  const find = (): Element | null => {
    const all = root.querySelectorAll(selector);
    return all.length > 0 ? all[all.length - 1] : null;
  };

  const applyFlash = (el: Element) => {
    el.classList.add(flashClass);
    if (query) clearHighlight = highlightMatchesIn(el, query, reveal.signal);
    removeTimer = window.setTimeout(() => {
      el.classList.remove(flashClass);
      clearHighlight?.();
      clearHighlight = null;
      removeTimer = null;
    }, opts.durationMs ?? FLASH_MS);
  };

  const check = () => {
    pollTimer = null;
    if (cancelled) return;
    const el = find();
    if (el) {
      applyFlash(el);
      return;
    }
    if (Date.now() >= deadline) return;
    pollTimer = window.setTimeout(check, FLASH_POLL_MS);
  };

  if (opts.afterRender) pollTimer = window.setTimeout(check, FLASH_POLL_MS);
  else check();

  return () => {
    cancelled = true;
    reveal.abort();
    if (pollTimer !== null) clearTimeout(pollTimer);
    if (removeTimer !== null) clearTimeout(removeTimer);
    find()?.classList.remove(flashClass);
    clearHighlight?.();
    clearHighlight = null;
  };
}

// The React side of the summary-seen report (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5.4): one native IntersectionObserver
// (threshold 0.5) over the Projects page's summary blocks, the Page Visibility API and the window's focus events, feeding `SummarySeenReporter`.
// Invisible: it draws nothing and changes nothing on screen. Without `send` (an older client or a demo with no box), or without IntersectionObserver,
// nothing is observed.

import { useCallback, useEffect, useRef } from "react";
import { SummarySeenReporter, type SeenReport, type SummaryBlockState } from "./summarySeen";

const SLUG_ATTR = "data-seen-slug";

export function useSummarySeen(send: ((items: SeenReport[]) => Promise<unknown>) | undefined, blocks: ReadonlyArray<SummaryBlockState>) {
  const reporter = useRef<SummarySeenReporter | null>(null);
  const observer = useRef<IntersectionObserver | null>(null);
  const elements = useRef(new Map<string, HTMLElement>());
  const refs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const sendRef = useRef(send);
  sendRef.current = send;
  const latest = useRef(blocks);
  latest.current = blocks;
  const enabled = send != null && typeof IntersectionObserver !== "undefined";

  useEffect(() => {
    if (!enabled) return;
    const r = new SummarySeenReporter({
      send: (items) => (sendRef.current ? sendRef.current(items) : Promise.resolve(null)),
      foreground: () => document.visibilityState === "visible" && document.hasFocus(),
      visible: () => document.visibilityState === "visible",
    });
    reporter.current = r;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const slug = (e.target as HTMLElement).getAttribute(SLUG_ATTR);
          if (slug) r.setVisible(slug, e.isIntersecting && e.intersectionRatio >= 0.5);
        }
      },
      { threshold: 0.5 },
    );
    observer.current = io;
    for (const el of elements.current.values()) io.observe(el);
    const changed = () => r.foregroundChanged();
    document.addEventListener("visibilitychange", changed);
    window.addEventListener("focus", changed);
    window.addEventListener("blur", changed);
    r.setBlocks(latest.current);
    return () => {
      document.removeEventListener("visibilitychange", changed);
      window.removeEventListener("focus", changed);
      window.removeEventListener("blur", changed);
      io.disconnect();
      observer.current = null;
      reporter.current = null;
      r.dispose();
    };
  }, [enabled]);

  const key = blocks.map((b) => `${b.slug}:${b.writtenAt ?? ""}`).join("|");
  useEffect(() => {
    reporter.current?.setBlocks(latest.current);
  }, [key]);

  /** The ref of one project's summary block: it is observed while mounted. The same function every render (a new one would re-attach the observer). */
  const blockRef = useCallback((slug: string) => {
    let ref = refs.current.get(slug);
    if (!ref) {
      ref = (el: HTMLElement | null) => {
        const prev = elements.current.get(slug);
        if (prev && prev !== el) {
          observer.current?.unobserve(prev);
          reporter.current?.setVisible(slug, false);
        }
        if (el) {
          el.setAttribute(SLUG_ATTR, slug);
          elements.current.set(slug, el);
          observer.current?.observe(el);
        } else elements.current.delete(slug);
      };
      refs.current.set(slug, ref);
    }
    return ref;
  }, []);

  return {
    blockRef,
    /** The refresh button of this project was pressed: its next newer text, once displayed, is reported at once. */
    refreshPressed: useCallback((slug: string) => reporter.current?.refreshPressed(slug), []),
    /** The refresh wrote nothing new. */
    refreshFailed: useCallback((slug: string) => reporter.current?.refreshFailed(slug), []),
  };
}

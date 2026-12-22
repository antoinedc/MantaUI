// The room a page leaves at its end for the composer floating over it (`PagePanel.tsx`). The app measures the floating block and asks the frame for that much (`pagePins.ts`, `{ mantaEndSpace }`); the box's
// script answers once it is there. A box that serves pages without the script never answers: `noRoom` then says so, and the panel keeps the frame above the composer instead, so nothing is ever unreadable.

import { useCallback, useEffect, useState, type RefObject } from "react";
import type { PageFrameHandle } from "./PageFrame";
import { END_SPACE_MAX } from "./pagePins";

/** How far the blur around the composer reaches above it: the last line clears that too. */
export const BLUR_REACH_PX = 24;
/** How long a page that has loaded may take to answer. */
export const END_SPACE_WAIT_MS = 1500;

export function usePageEndSpace({ frameRef, float, loaded, src }: { frameRef: RefObject<PageFrameHandle>; /** the floating block, once it is drawn */ float: HTMLElement | null; loaded: boolean; src: string | null }) {
  const [height, setHeight] = useState(0);
  const [answered, setAnswered] = useState(false);
  const [waited, setWaited] = useState(false);

  useEffect(() => {
    if (!float) return;
    const measure = () => setHeight(float.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(float);
    return () => ro.disconnect();
  }, [float]);

  // another document: what the last one answered is gone
  useEffect(() => {
    setAnswered(false);
    setWaited(false);
  }, [src]);
  const asking = loaded && height > 0;
  useEffect(() => {
    if (!asking) return;
    frameRef.current?.post({ mantaEndSpace: { px: Math.min(END_SPACE_MAX, Math.ceil(height) + BLUR_REACH_PX) } });
  }, [frameRef, asking, height]);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setWaited(true), END_SPACE_WAIT_MS);
    return () => clearTimeout(t);
  }, [asking, src]);

  const onApplied = useCallback(() => setAnswered(true), []);
  return { height, noRoom: waited && !answered, onApplied };
}

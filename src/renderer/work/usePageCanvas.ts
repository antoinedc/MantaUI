// What the panel holds about the page's mockup boards: tells the frame the app's state (`mantaTools`, once loaded and on every change), keeps its `canvas` answer, and presses Full size.
// An old box's page never answers, so there is no canvas and the panel is as it was.

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useStore } from "../store";
import { useResolvedTheme } from "../theme";
import type { PageFrameHandle } from "./PageFrame";
import { FULL_ANSWER_MS, toolsMessage, type FrameCanvas } from "./pageTools";

export function usePageCanvas({ frameRef, loaded, src, latest, foot }: { frameRef: RefObject<PageFrameHandle>; loaded: boolean; src: string | null; /** the latest version's number */ latest: number | null; /** how much of the frame's foot the app covers */ foot: number }) {
  const dark = useResolvedTheme() === "dark";
  const [heard, setHeard] = useState<{ src: string; canvas: FrameCanvas } | null>(null);
  const canvas = heard && heard.src === src ? heard.canvas : null;
  const seq = useRef(0);
  const waiting = useRef<{ full: boolean; timer: ReturnType<typeof setTimeout> } | null>(null);
  const stopWaiting = useCallback(() => {
    if (waiting.current) clearTimeout(waiting.current.timer);
    waiting.current = null;
  }, []);
  // another document: a press on the last one is nothing any more
  useEffect(() => stopWaiting, [src, stopWaiting]);

  useEffect(() => {
    if (!loaded || latest === null) return;
    frameRef.current?.post(toolsMessage({ latest, dark, foot }));
  }, [frameRef, loaded, src, latest, dark, foot]);

  const onCanvas = useCallback(
    (next: FrameCanvas) => {
      if (!src) return;
      if (waiting.current?.full === next.full) stopWaiting();
      setHeard({ src, canvas: next });
    },
    [src, stopWaiting],
  );

  const toggleFull = () => {
    if (!canvas || latest === null) return;
    const full = !canvas.full;
    frameRef.current?.post(toolsMessage({ latest, dark, foot, act: { seq: ++seq.current, kind: full ? "full" : "unfull" } }));
    stopWaiting();
    waiting.current = {
      full,
      timer: setTimeout(() => {
        waiting.current = null;
        useStore.getState().pushAppToast({ tone: "error", message: "The page didn’t answer, so full size didn’t change." });
      }, FULL_ANSWER_MS),
    };
  };

  return { canvas, onCanvas, toggleFull };
}

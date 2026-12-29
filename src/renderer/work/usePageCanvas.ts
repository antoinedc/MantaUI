// What the panel holds about the page's mockup boards: tells the frame the app's state (`mantaTools`, once loaded and on every change), keeps its `canvas` answer, and presses Full size.
// An old box's page never answers, so there is no canvas and the panel is as it was.

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useResolvedTheme } from "../theme";
import type { PageFrameHandle } from "./PageFrame";
import { FULL_ANSWER_MS, SETTLE_MS, toolsMessage, type FrameCanvas, type ToolState } from "./pageTools";

export function usePageCanvas({ frameRef, loaded, src, latest, foot, state }: { frameRef: RefObject<PageFrameHandle>; loaded: boolean; src: string | null; /** the latest version's number */ latest: number | null; /** how much of the frame's foot the app covers */ foot: number; state: ToolState }) {
  const stateRef = useRef(state);
  stateRef.current = state;
  const stateJson = JSON.stringify(state);
  const dark = useResolvedTheme() === "dark";
  const [heard, setHeard] = useState<{ src: string; canvas: FrameCanvas } | null>(null);
  const canvas = heard && heard.src === src ? heard.canvas : null;
  // a press the page didn't confirm; a late confirmation takes the sentence away
  const [failed, setFailed] = useState<{ src: string; full: boolean } | null>(null);
  const unanswered = failed !== null && failed.src === src && canvas?.full !== failed.full;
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
    frameRef.current?.post(toolsMessage({ latest, dark, foot, state: stateRef.current }));
  }, [frameRef, loaded, src, latest, dark, foot, stateJson]);

  const onCanvas = useCallback(
    (next: FrameCanvas) => {
      if (!src) return;
      if (waiting.current?.full === next.full) stopWaiting();
      setHeard({ src, canvas: next });
    },
    [src, stopWaiting],
  );

  // asks the page to submit what is being typed; resolves on its answer, or after `SETTLE_MS` when it gives none
  const now = useRef({ latest, dark, foot });
  now.current = { latest, dark, foot };
  const waiters = useRef(new Map<number, () => void>());
  const settled = useCallback((n: number) => waiters.current.get(n)?.(), []);
  const settle = useCallback(
    () =>
      new Promise<void>((resolve) => {
        const { latest, dark, foot } = now.current;
        if (latest === null || !frameRef.current) return resolve();
        const n = ++seq.current;
        const done = () => {
          clearTimeout(timer);
          waiters.current.delete(n);
          resolve();
        };
        const timer = setTimeout(done, SETTLE_MS);
        waiters.current.set(n, done);
        frameRef.current.post(toolsMessage({ latest, dark, foot, state: stateRef.current, act: { seq: n, kind: "settle" } }));
      }),
    [frameRef],
  );

  const toggleFull = () => {
    if (!canvas || !src || latest === null) return;
    setFailed(null);
    const full = !canvas.full;
    frameRef.current?.post(toolsMessage({ latest, dark, foot, state, act: { seq: ++seq.current, kind: full ? "full" : "unfull" } }));
    stopWaiting();
    waiting.current = {
      full,
      timer: setTimeout(() => {
        waiting.current = null;
        // said in the panel, not as a toast: the panel is a modal, and a toast is held until it closes
        setFailed({ src, full });
      }, FULL_ANSWER_MS),
    };
  };

  return { canvas, onCanvas, toggleFull, unanswered, settle, settled };
}

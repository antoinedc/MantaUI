// The controls the viewer's head has for a mockup: Full size, drawn only when the page's frame says it has a canvas and its boards aren't stacked. The same button leaves.

import { Fullscreen, Redo2, Undo2 } from "lucide-react";
import type { FrameCanvas } from "./pageTools";

export function PageToolsHead({ canvas, onFull }: { canvas: FrameCanvas | null; /** `byPointer`: pressed with a mouse or a finger, not from the keyboard */ onFull: (byPointer: boolean) => void }) {
  if (!canvas?.zoom || canvas.narrow) return null;
  return (
    <button type="button" className="wm-btn wm-pfull" title="Full size" aria-pressed={canvas.full} data-keys="" onClick={(e) => onFull(e.detail > 0)}>
      <Fullscreen size={14} aria-hidden="true" />
      <span className="wm-blabel">Full size</span>
    </button>
  );
}

/** Undo and Redo, there once there is something to undo. */
export function HistoryButtons({ canUndo, canRedo, onUndo, onRedo }: { canUndo: boolean; canRedo: boolean; /** `byPointer`: pressed with a mouse or a finger, not from the keyboard */ onUndo: (byPointer: boolean) => void; onRedo: (byPointer: boolean) => void }) {
  if (!canUndo && !canRedo) return null;
  return (
    <>
      <button type="button" className="wm-btn" title="Undo" aria-label="Undo" disabled={!canUndo} data-keys="" onClick={(e) => onUndo(e.detail > 0)}>
        <Undo2 size={14} aria-hidden="true" />
      </button>
      <button type="button" className="wm-btn" title="Redo" aria-label="Redo" disabled={!canRedo} data-keys="" onClick={(e) => onRedo(e.detail > 0)}>
        <Redo2 size={14} aria-hidden="true" />
      </button>
    </>
  );
}

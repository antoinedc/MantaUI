// The controls the viewer's head has for a mockup: Full size, drawn only when the page's frame says it has a canvas and its boards aren't stacked. The same button leaves.

import { Fullscreen } from "lucide-react";
import type { FrameCanvas } from "./pageTools";

export function PageToolsHead({ canvas, onFull }: { canvas: FrameCanvas | null; onFull: () => void }) {
  if (!canvas?.zoom || canvas.narrow) return null;
  return (
    <button type="button" className="wm-btn wm-pfull" title="Full size" aria-pressed={canvas.full} onClick={onFull}>
      <Fullscreen size={14} aria-hidden="true" />
      <span className="wm-blabel">Full size</span>
    </button>
  );
}

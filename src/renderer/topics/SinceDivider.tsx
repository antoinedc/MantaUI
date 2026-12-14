// "Since you were here · when": the line before the first message that arrived after the founder last looked (consolidated work, phase 3).
// A plain separator — not a control. When the chat has scrolled to it, it flashes once (not under reduced motion).

import { memo } from "react";
import "./topics.css";

export const SinceDivider = memo(function SinceDivider({ label }: { label: string }) {
  return (
    <div className="manta-since mb-3" role="separator" aria-label={label} data-testid="since-divider">
      <span>{label}</span>
      <span className="line" />
    </div>
  );
});

// DelayedLoader — the circling loader (today's MantaLoader, unchanged), shown only for a read that is still pending after 300 ms (UI build plan §2.2 #7).
// A read that settles sooner never shows it, so a fast screen doesn't flash a spinner; one that takes longer shows it until the frame it settles. A running
// turn, a running task and a busy project are NOT loads: they use StatusLogo `run`. The boot screen keeps MantaLoader as it is.

import { MantaLoader } from "../MantaLoader";
import { useAfter } from "../agents/useAgentsRead";

export const LOADER_DELAY_MS = 300;

export function DelayedLoader({ pending, delayMs = LOADER_DELAY_MS, label = "Loading" }: { pending: boolean; delayMs?: number; label?: string }) {
  const late = useAfter(pending, delayMs);
  // `pending &&` as well as `late`: `late` is reset one render after `pending` drops, and the loader must not outlive the read by that frame
  if (!pending || !late) return null;
  return (
    <div className="wm-loader" role="status">
      <MantaLoader size="screen" label={label} />
    </div>
  );
}

/** Compact timer: "45s" / "57m" / "2h57m" / "3h" (zero parts dropped). "0s" for a non-positive or non-finite input. */
export function formatTimerDuration(ms: number): string;
/** How far away a moment is: "45m" / "2h10m" / "1d2h" / "2d"; "under a minute" below 60 s; "now" for a non-positive or non-finite input. */
export function formatResetDistance(deltaMs: number): string;
/**
 * A wait the Accounts surfaces print ("retry in …", "resets in …"): rounded UP to a
 * whole minute (at least 1m), then on the `formatResetDistance` ladder. Null when there is no wait.
 */
export function formatWait(ms: number | null | undefined): string | null;

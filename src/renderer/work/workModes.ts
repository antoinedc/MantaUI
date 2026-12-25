// The box capabilities the work screens need. The new layout is always on (UI build plan P11, hard cut-over): there is no switch, no `data-ui` attribute and
// no second layout. A box that predates the work reads is told so in one line (`useBoxTooOld`); the desktop and web client ship with their box.

import { useStore } from "../store";

/** Advertised by the box when `work:*` and `artifacts:ready/all/get/seen/dismiss` are registered (src/server/boxCapabilities.mjs). */
export const WORK_READS_CAPABILITY = "work-reads-1";
/** Advertised when `needs:context` and the `contextKey` on Needs-you entries are there (W5b). The decision Context panel is not rendered without it. */
export const NEEDS_CONTEXT_CAPABILITY = "needs-context-1";

/** Advertised while the box recovers failed tasks or asks about them. The screens then show no Failed state; without it (off, or an older box) they are unchanged. */
export const FAILURE_RECOVERY_CAPABILITY = "failure-recovery-1";

export function useRecoveryOn(): boolean {
  return useStore((s) => s.boxCapabilities.ids.includes(FAILURE_RECOVERY_CAPABILITY));
}

/** The box answered the capability read and does not offer the work reads. While it has not answered (or could not be asked) this is false: a failure is not evidence of an old box. */
export function useBoxTooOld(): boolean {
  return useStore((s) => s.boxCapabilities.loadedOnce && !s.boxCapabilities.ids.includes(WORK_READS_CAPABILITY));
}

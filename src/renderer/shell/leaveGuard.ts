// Asking before the shell moves away from a page with unsaved edits (the routine's settings page is the one that has them). One guard at most: the page that has edits sets it while it has them, and every move of the
// shell's page goes through `runLeave` (App's `setWmView` does), so the sidebar, the palette and the page's own links all ask the same way. Nothing here draws the question: the guard does.

type Guard = (proceed: () => void) => void;

let guard: Guard | null = null;

/** Ask `guard` before every move away. Returns the function that takes it off again (a guard that was replaced meanwhile stays). */
export function setLeaveGuard(g: Guard): () => void {
  guard = g;
  return () => {
    if (guard === g) guard = null;
  };
}

/** Do `proceed` now, or hand it to the guard, which runs it only if the person chooses to leave. */
export function runLeave(proceed: () => void): void {
  if (guard) guard(proceed);
  else proceed();
}

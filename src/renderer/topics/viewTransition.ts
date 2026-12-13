// Entering and leaving a topic's focus is a same-document view transition (modern-web-guidance `same-document-transitions`): the
// update runs inside `document.startViewTransition`, flushed synchronously so the browser captures the new state. Off under
// reduced motion and where the API does not exist (jsdom, an older browser): the update then just runs.

import { flushSync } from "react-dom";

type Starter = (cb: () => void | Promise<void>) => unknown;

const prefersReducedMotion = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function withViewTransition(update: () => void, after?: () => void): void {
  const start = (typeof document !== "undefined" ? (document as unknown as { startViewTransition?: Starter }).startViewTransition : undefined)?.bind(document);
  if (!start || prefersReducedMotion()) {
    update();
    after?.();
    return;
  }
  start(() => {
    flushSync(update);
    after?.();
  });
}

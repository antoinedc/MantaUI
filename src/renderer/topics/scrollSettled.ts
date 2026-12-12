// Resolves when a programmatic scroll of `el` has finished (modern-web-guidance `scroll-completion-effects`): the `scrollend` event, with
// a short timer for the cases where none fires (the scroll was a no-op, an older browser, jsdom). Effects that must follow the scroll
// (the "Since you were here" arrival highlight) await this instead of guessing a delay.

export const SCROLL_SETTLE_FALLBACK_MS = 700;

export function scrollSettled(el: HTMLElement | null, fallbackMs = SCROLL_SETTLE_FALLBACK_MS): Promise<void> {
  return new Promise((resolve) => {
    if (!el) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.removeEventListener("scrollend", finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, fallbackMs);
    el.addEventListener("scrollend", finish, { once: true });
  });
}

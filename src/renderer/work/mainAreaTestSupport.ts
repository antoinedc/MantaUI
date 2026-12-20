// Test support for the panels that expand into the main area (`expandPanel.tsx`): a `<main>` whose left edge is where the test says (jsdom has no layout), in a window of the width it says.

import { vi } from "vitest";

const rect = (left: number, width: number): DOMRect => ({ left, right: left + width, top: 0, bottom: 900, width, height: 900, x: left, y: 0, toJSON() {} });

/** The shell's main area, as App draws it: its left edge at `left` (the sidebar's width), the window `windowWidth` wide. Replaces any `<main>` an earlier call made. */
export function mainAt(left: number, windowWidth = 1200): void {
  document.querySelector("main")?.remove();
  const main = document.createElement("main");
  document.body.appendChild(main);
  vi.spyOn(main, "getBoundingClientRect").mockReturnValue(rect(left, windowWidth - left));
  Object.defineProperty(window, "innerWidth", { configurable: true, value: windowWidth });
}

/** Put the document back: no `<main>`, the window at jsdom's default width. */
export function resetMainArea(): void {
  document.querySelector("main")?.remove();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
}

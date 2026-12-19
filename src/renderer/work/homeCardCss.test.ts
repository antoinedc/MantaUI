// Home's project card is a <button> laid out as a flex column. In the Chromium the desktop app ships (Electron 31, Chromium 126) a button's own style is `align-items: flex-start`, so the
// card's children (the 24-hour strip, the axis with "24 h" and the running count) shrink to their content: the strip is drawn 0 px wide and the two axis labels stick together. A newer
// Chromium (Playwright's, a browser) stretches them without being told, so only this pin and `scripts/visual/wm-polish-electron.cjs` (the real Electron) can see it.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/renderer/work/wmShell.css"), "utf8");
const rule = (selector: string) => {
  const m = css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`));
  if (!m) throw new Error(`no ${selector} rule in wmShell.css`);
  return m[1];
};

describe("Home's project card (a <button>, so Chromium 126's flex-start applies)", () => {
  it("stretches its children: it says align-items: stretch itself", () => {
    expect(rule(".wm-pc")).toMatch(/display:\s*flex/);
    expect(rule(".wm-pc")).toMatch(/flex-direction:\s*column/);
    expect(rule(".wm-pc")).toMatch(/align-items:\s*stretch/);
  });
});

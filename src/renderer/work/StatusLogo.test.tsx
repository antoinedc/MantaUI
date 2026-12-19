// @vitest-environment jsdom
//
// StatusLogo (UI build plan A0.5): its accessible name is the state word, so nothing is said by colour or motion alone; and the breathing is declared only where
// motion is allowed, so under `prefers-reduced-motion: reduce` the mark stays at full opacity. jsdom has no animation engine: the reduced-motion half is read from
// the stylesheet here, and run in a real Chromium by scripts/visual/wm-foundations.mjs (`getAnimations()` under both preferences).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mount, type Harness } from "../testHarness";
import { LOGO_WORDS, StatusLogo, type LogoState } from "./StatusLogo";

const CSS = readFileSync(resolve(process.cwd(), "src/renderer/work/workPrimitives.css"), "utf8");

describe("StatusLogo", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("names its state: the accessible name is the state word", () => {
    const words: Record<LogoState, string> = { run: "Running", ok: "Done", you: "Needs you", wait: "Waiting", bad: "Failed", queued: "Queued", idle: "Idle" };
    for (const [state, word] of Object.entries(words) as Array<[LogoState, string]>) {
      h = mount(<StatusLogo state={state} />);
      const el = h.container.querySelector('[role="img"]')!;
      expect(el.getAttribute("aria-label")).toBe(word);
      expect(el.getAttribute("data-state")).toBe(state);
      h.unmount();
      h = null;
    }
    expect(Object.keys(LOGO_WORDS).sort()).toEqual(Object.keys(words).sort());
  });

  it("`still` keeps the state and its name but takes the breathing away (Home cards don't animate)", () => {
    h = mount(<StatusLogo state="run" still />);
    const el = h.container.querySelector('[role="img"]')!;
    expect(el.getAttribute("aria-label")).toBe("Running");
    expect(el.hasAttribute("data-still")).toBe(true);
    // the breathing rule is declared only for a mark that is not still
    expect(CSS).toMatch(/\.wm-logo\[data-state="run"\]:not\(\[data-still\]\)\s*\{\s*animation:/);
  });

  it("is the shipped mark as a mask, not a redrawn path", () => {
    h = mount(<StatusLogo state="run" />);
    expect(h.container.querySelector("svg, path, img")).toBeNull();
    expect(CSS).toMatch(/\.wm-logo\s*\{[^}]*mask:\s*url\("\.\.\/assets\/manta-mark-128\.png"\)/);
  });

  it("breathes only where motion is allowed: no animation outside the no-preference media query", () => {
    const outside = CSS.replace(/@media \(prefers-reduced-motion: no-preference\)\s*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, "");
    const rules = [...outside.matchAll(/([^{}]*\.wm-logo[^{}]*)\{([^}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(0);
    for (const [, sel, body] of rules) expect(body, sel.trim()).not.toMatch(/animation\s*:/);
    // …and the breathing itself is declared, for `run` only, with the spec's numbers
    expect(CSS).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.wm-logo\[data-state="run"\]:not\(\[data-still\]\)\s*\{\s*animation:\s*wm-breathe 2\.6s ease-in-out infinite;/);
    expect(CSS).toMatch(/@keyframes wm-breathe\s*\{\s*0%, 100%\s*\{\s*opacity:\s*1;\s*transform:\s*scale\(1\);\s*\}\s*50%\s*\{\s*opacity:\s*0\.45;\s*transform:\s*scale\(0\.92\);/);
  });
});

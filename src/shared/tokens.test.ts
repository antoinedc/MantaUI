// The renderer's palette (UI build plan §2.2, A0.2 values, A0.4; folded into tokens.css at the cut-over, P11): the approved values, `color-scheme` per resolved theme, and every pair the
// app gates on (src/shared/contrast.mjs) clears its minimum. The computed-style half (the real cascade) is run in Chromium by scripts/visual/wm-foundations.mjs. The iPhone does not read this
// file (scripts/ios-tokens.css, pinned by scripts/gen-swift-tokens.test.mjs).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkContrast, contrastRatio, parseThemeVars } from "./contrast.mjs";

const CSS = readFileSync(new URL("../renderer/tokens.css", import.meta.url), "utf8");
const themes = ["light", "dark"] as const;

const effective = (theme: (typeof themes)[number]) => parseThemeVars(theme, CSS);

describe("tokens.css", () => {
  it("A0.2 gives the canvas the approved values", () => {
    expect(parseThemeVars("light", CSS).canvas).toBe("#F3F6FA");
    expect(parseThemeVars("dark", CSS).canvas).toBe("#0D1118");
  });

  it("A0.2 sets color-scheme per resolved theme, so scrollbars and form controls follow the preference", () => {
    for (const theme of themes) {
      const block = new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`).exec(CSS);
      expect(block, theme).not.toBeNull();
      expect(block![1]).toMatch(new RegExp(`color-scheme:\\s*${theme};`));
    }
  });

  it("adds the new names and the heading scale", () => {
    for (const theme of themes) {
      const v = parseThemeVars(theme, CSS);
      for (const name of ["brand-2", "brand-deep", "sunk", "hover", "line2", "wait", "wait-bg"]) expect(v[name], `${theme} --${name}`).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
    expect(CSS).toMatch(/--brand-grad:\s*linear-gradient\(120deg, #3FD2FF 0%, #1D6FE6 60%, #125DCE 100%\)/);
    expect(CSS).toMatch(/--font-size-h1:\s*27px/);
    expect(CSS).toMatch(/@media \(max-width: 760px\)\s*\{\s*:root\s*\{\s*--font-size-h1:\s*23px/);
  });

  it("A0.4 has eight project hues per theme, each at least 3:1 against --card", () => {
    for (const theme of themes) {
      const v = effective(theme);
      const hues = Object.keys(v).filter((k) => /^hue-\d+$/.test(k));
      expect(hues, theme).toHaveLength(8);
      for (const k of hues) expect(contrastRatio(v[k], v.card), `${theme} --${k} ${v[k]} on ${v.card}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("A0.4 text on the brand fill reaches 4.5:1", () => {
    for (const theme of themes) {
      const v = effective(theme);
      expect(contrastRatio(v["on-accent"], v["accent-solid"]), theme).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("every pair the app's contrast gate checks still clears its minimum on the new palette", () => {
    for (const theme of themes) expect(checkContrast(theme, effective(theme)), theme).toEqual([]);
  });
});

describe("the stylesheets", () => {
  // The primitives' stylesheet is imported for every window: it describes the primitives' own classes only.
  it("workPrimitives.css only selects the primitives' own classes", () => {
    const css = readFileSync(new URL("../renderer/work/workPrimitives.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = [...css.matchAll(/(?:^|[};])\s*([^{}@;]+?)\s*\{/g)].map((m) => m[1].trim()).filter((s) => !/^(\d+%|from|to)(,|$)/.test(s) && !/^\d+%, \d+%$/.test(s));
    expect(selectors.length).toBeGreaterThan(10);
    for (const sel of selectors) for (const part of sel.split(",")) expect(part.trim(), sel).toMatch(/(\.wm-|dialog\.wm-sheet)/);
  });

  it("index.css imports tokens.css first, then the primitives", () => {
    const index = readFileSync(new URL("../renderer/index.css", import.meta.url), "utf8");
    const order = ['@import "./tokens.css";', '@import "./work/workPrimitives.css";'].map((l) => index.indexOf(l));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(index).not.toContain("tokens-wm");
  });
});

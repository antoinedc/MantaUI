// Every selector in workConversation.css is a `.wm-` class (drawn only by work-mode components) or starts with `:root` (P6).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

describe("workConversation.css", () => {
  const css = strip(read("./workConversation.css"));
  const selectors = [...css.matchAll(/(?:^|[};])\s*([^{}@;]+?)\s*\{/g)].map((m) => m[1].trim()).filter((s) => !/^(\d+%|from|to)(,|$)/.test(s));

  it("only selects its own scope", () => {
    expect(selectors.length).toBeGreaterThan(20);
    for (const sel of selectors) for (const part of sel.split(/,(?![^(]*\))/)) expect(part.trim(), sel).toMatch(/^(:root |\.wm-)/);
  });

  it("restyles the composer box and the session header (the conversation surface paints nothing: wmChrome.test.ts)", () => {
    for (const sel of [".wm-composer-box > .manta-composer-input-row", ".manta-session-header"]) expect(css).toContain(`:root ${sel}`);
  });

  it("keeps the recording, paused and refreshing signals, on the box that now holds the row", () => {
    for (const state of ["manta-recording", "manta-recording-paused", "border-accent"]) expect(css).toContain(`.wm-composer-box:has(> .${state})`);
  });

  it("draws the status lines, the compact artifact card and the show-where ring, with no ring motion where motion is reduced", () => {
    for (const sel of [".wm-st", ".wm-chatart", ".wm-message-hl"]) expect(css).toContain(`${sel} {`);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.wm-message-hl,\s*\.wm-message-hl \[data-user-bubble\] \{\s*animation: none;/);
  });

  it("keeps a status line's air to half of what it was: 8px above and below (14px before), 1px between lines (2px before), in the spacing tokens", () => {
    const tokens = (name: string) => Number(/--sp-[\w]+:\s*(\d+)px/.exec(read("../tokens.css").match(new RegExp(`--${name}:[^;]+;`))![0])![1]);
    const margin = /\.wm-st \{[^}]*?margin:\s*var\(--(sp-\w+)\) auto;/.exec(css);
    const gap = /\.wm-stlines \{[^}]*?gap:\s*var\(--(sp-\w+)\);/.exec(css);
    expect(margin, "the chip's margin is a spacing token").not.toBeNull();
    expect(gap, "the lines' gap is a spacing token").not.toBeNull();
    expect(tokens(margin![1])).toBeLessThanOrEqual(8);
    expect(tokens(gap![1])).toBeLessThanOrEqual(1);
  });

  it("has no inline fold for a status line any more (the chip opens a panel)", () => {
    for (const gone of [".wm-st-body", ".wm-st-chev", ".wm-st-who"]) expect(css).not.toContain(gone);
  });

  it("is imported after the palette and the primitives", () => {
    const index = read("../index.css");
    const order = ['@import "./tokens.css";', '@import "./work/workPrimitives.css";', '@import "./work/workConversation.css";'].map((l) => index.indexOf(l));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

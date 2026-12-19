// With the work-modes switch off nothing of the conversation restyle may match (P6): every selector in workConversation.css is a `.wm-` class (drawn only by
// work-mode components) or starts with `:root[data-ui="wm"]`, and the stylesheet is imported for every window, after the palette.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

describe("workConversation.css", () => {
  const css = strip(read("./workConversation.css"));
  const selectors = [...css.matchAll(/(?:^|[};])\s*([^{}@;]+?)\s*\{/g)].map((m) => m[1].trim()).filter((s) => !/^(\d+%|from|to)(,|$)/.test(s));

  it("only selects the switch's own scope", () => {
    expect(selectors.length).toBeGreaterThan(20);
    for (const sel of selectors) for (const part of sel.split(/,(?![^(]*\))/)) expect(part.trim(), sel).toMatch(/^(:root\[data-ui="wm"\]|\.wm-)/);
  });

  it("restyles the composer box, the session header and the conversation surface", () => {
    for (const sel of [".wm-composer-box > .manta-composer-input-row", ".manta-session-header", ".manta-chat-panel"]) expect(css).toContain(`:root[data-ui="wm"] ${sel}`);
  });

  it("keeps the recording, paused and refreshing signals, on the box that now holds the row", () => {
    for (const state of ["manta-recording", "manta-recording-paused", "border-accent"]) expect(css).toContain(`.wm-composer-box:has(> .${state})`);
  });

  it("draws the status lines, the compact artifact card and the show-where ring, with no Dismiss on the card and no ring motion where motion is reduced", () => {
    for (const sel of [".wm-st", ".wm-st-body", ".wm-chatart", ".wm-message-hl"]) expect(css).toContain(`${sel} {`);
    expect(css).toMatch(/\.wm-chatart \.wm-adis \{\s*display: none;/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.wm-message-hl,\s*\.wm-message-hl \[data-user-bubble\] \{\s*animation: none;/);
  });

  it("is imported after the palette and the primitives", () => {
    const index = read("../index.css");
    const order = ['@import "./tokens-wm.css";', '@import "./work/workPrimitives.css";', '@import "./work/workConversation.css";'].map((l) => index.indexOf(l));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

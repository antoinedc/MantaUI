// The bar's line shows a list one project per line (spec docs/superpowers/specs/2026-12-29-voice-fluid-calls.md §3.5): jsdom applies no
// stylesheet, so the rule itself is read.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("./voiceBar.css", import.meta.url), "utf8");

it("keeps the line breaks of what is shown", () => {
  expect(css.match(/^\.voice-bar-line \{([^}]*)\}/m)![1]).toMatch(/white-space:\s*pre-line;/);
});

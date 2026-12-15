import { describe, expect, it } from "vitest";
import { isRawMarkdown, usableSummary } from "./fleetSummary";

describe("isRawMarkdown", () => {
  it("recognises headings, lists, fences, inline code, bold, links, quotes, tables and emphasis", () => {
    for (const raw of ["## Summary\nDone", "- one\n- two", "1. first", "Use `npm test` now", "**Done** and shipped", "see [the report](http://x.y)", "> quoted", "| a | b |", "```js\nx\n```", "It is *really* done"]) {
      expect(isRawMarkdown(raw), raw).toBe(true);
    }
  });
  it("does not mistake snake_case, a lone star or a hyphen inside a sentence for Markdown", () => {
    expect(isRawMarkdown("The user_id column is now indexed - queries are faster.")).toBe(false);
    expect(isRawMarkdown("Rated 4.5 stars * the best so far")).toBe(false);
  });
});

describe("usableSummary (a stored summary that is raw Markdown is never drawn)", () => {
  it("keeps a plain summary and refuses one whose title, short text or text is Markdown", () => {
    const plain = { title: "Booking review ready", short: "The review screen shows every change.", text: "The review screen shows every change." };
    expect(usableSummary(plain)).toEqual(plain);
    expect(usableSummary({ ...plain, title: "## Booking review" })).toBeNull();
    expect(usableSummary({ ...plain, short: "**Done** and shipped" })).toBeNull();
    expect(usableSummary({ ...plain, text: "see [it](http://x.y)" })).toBeNull();
    expect(usableSummary(null)).toBeNull();
    expect(usableSummary({ title: null, short: null, text: "One plain line." })).toEqual({ title: null, short: null, text: "One plain line." });
  });
});

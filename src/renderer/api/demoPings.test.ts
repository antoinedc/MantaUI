import { describe, expect, it } from "vitest";
import { DEMO_PINGS, demoPingsAsked } from "./demoPings";

describe("demo pings", () => {
  it("sends nothing unless the address asks, all four for `all`, or the kinds listed", () => {
    expect(demoPingsAsked("?demo&ui=wm")).toEqual([]);
    expect(demoPingsAsked("?pings=all")).toHaveLength(4);
    expect(demoPingsAsked("?pings=decision,failure").map((p) => p.kind)).toEqual(["decision", "failure"]);
  });

  it("are the mockup's words, one tag each", () => {
    expect(DEMO_PINGS.map((p) => p.title)).toEqual(["Envie needs you", "Ready: TestFlight notes", "Ronda: a check failed", "Ready: 6 files for Instagram templates"]);
    expect(new Set(DEMO_PINGS.map((p) => p.tag)).size).toBe(DEMO_PINGS.length);
  });
});

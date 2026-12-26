import { describe, it, expect } from "vitest";
import type { HandoffRecord } from "../shared/api";
import type { OpencodePart } from "../shared/types";
import {
  buildPreviousEntries,
  creatingRecord,
  describeHandoffError,
  eventOfRecord,
  isHandoffToolPart,
  nextHandoffMode,
  normalizeHandoffMode,
  previousEntryLabel,
  shouldSwitchPane,
  earlierPartOf,
} from "./handoff";

function rec(over: Partial<HandoffRecord> = {}): HandoffRecord {
  return {
    id: "hof_a",
    fromSessionId: "ses_old",
    kind: "suggest",
    trigger: "user",
    state: "ready",
    text: "## Goal\nship it",
    createdAt: 100,
    updatedAt: 100,
    ...over,
  };
}

describe("the agent's handoff call", () => {
  it("is recognised by the tool's name", () => {
    const part = (tool: string) => ({ id: "p", messageID: "m", type: "tool", tool }) as unknown as OpencodePart;
    expect(isHandoffToolPart(part("handoff"))).toBe(true);
    expect(isHandoffToolPart(part("manta_handoff"))).toBe(true);
    expect(isHandoffToolPart(part("bash"))).toBe(false);
  });
});

describe("shouldSwitchPane", () => {
  const ev = { fromSessionId: "ses_old", successorId: "ses_new", state: "committed", how: "clear" } as const;
  it("switches a pane showing the predecessor when a replacement commits", () => {
    expect(shouldSwitchPane("ses_old", ev)).toBe(true);
  });
  it("does not switch a pane showing anything else", () => {
    expect(shouldSwitchPane("ses_new", ev)).toBe(false);
    expect(shouldSwitchPane("ses_unrelated", ev)).toBe(false);
  });
  it("never switches from an event for a branch", () => {
    expect(shouldSwitchPane("ses_old", { ...ev, how: "new-session" })).toBe(false);
  });
  it("waits for the commit and for a named successor", () => {
    expect(shouldSwitchPane("ses_old", { ...ev, state: "starting" })).toBe(false);
    expect(shouldSwitchPane("ses_old", { ...ev, state: "ready" })).toBe(false);
    expect(shouldSwitchPane("ses_old", { ...ev, successorId: undefined })).toBe(false);
  });
  it("reads a record as the event the bus would have sent", () => {
    const r = rec({ state: "committed", how: "clear", successorId: "ses_new" });
    expect(shouldSwitchPane("ses_old", eventOfRecord(r))).toBe(true);
  });
});

describe("mode", () => {
  it("cycles auto → suggest → off → auto", () => {
    expect(nextHandoffMode("auto")).toBe("suggest");
    expect(nextHandoffMode("suggest")).toBe("off");
    expect(nextHandoffMode("off")).toBe("auto");
  });
  it("defaults anything unknown (or absent, on an older box) to suggest", () => {
    expect(normalizeHandoffMode(undefined)).toBe("suggest");
    expect(normalizeHandoffMode("nope")).toBe("suggest");
    expect(normalizeHandoffMode("auto")).toBe("auto");
    expect(normalizeHandoffMode("off")).toBe("off");
    expect(normalizeHandoffMode("suggest")).toBe("suggest");
  });
});

describe("describeHandoffError", () => {
  it("words the box's codes", () => {
    expect(describeHandoffError(new Error("already_started"))).toMatch(/already started/);
    expect(describeHandoffError(new Error("busy"))).toMatch(/busy/);
    expect(describeHandoffError(new Error("not_ready"))).toMatch(/isn't ready/);
    expect(describeHandoffError(new Error("HTTP 404"))).toMatch(/expired/);
    expect(describeHandoffError(new Error("dismissed"))).toMatch(/dismissed/);
    expect(describeHandoffError(new Error("This handoff can no longer be dismissed."))).toBe("This handoff can no longer be dismissed.");
    expect(describeHandoffError(new Error("boom"))).toBe("boom");
    expect(describeHandoffError(undefined)).toBe("Something went wrong.");
  });
});

describe("previous sessions", () => {
  it("lists previous sessions newest first, deduped, titled", () => {
    const entries = buildPreviousEntries(
      [
        { id: "ses_b", kind: "previous", at: 200 },
        { id: "ses_a", kind: "previous", at: 100 },
        { id: "ses_o", kind: "branched-from", at: 150 },
        { id: "ses_b", kind: "previous", at: 200 },
      ],
      { ses_b: "  Second  ", ses_o: "Origin" },
    );
    expect(entries.map((e) => e.id)).toEqual(["ses_b", "ses_o", "ses_a"]);
    expect(entries.map((e) => previousEntryLabel(e))).toEqual(["Second", "Branched from Origin", "Untitled session"]);
  });
  it("finds the committed record that created a session", () => {
    const a = rec({ id: "a", successorId: "ses_new", state: "committed", createdAt: 1 });
    const b = rec({ id: "b", successorId: "ses_new", state: "failed", createdAt: 2 });
    expect(creatingRecord([a, b], "ses_new")?.id).toBe("a");
    expect(creatingRecord([b], "ses_new")).toBeNull();
  });
});

describe("earlierPartOf (a continued conversation's 'Earlier part')", () => {
  const prev = (id: string, at: number, kind: "previous" | "branched-from" = "previous") => ({ id, kind, at, title: `T ${id}` });
  const creating = { how: "clear" as const, text: "  ## Goal\nship it  ", createdAt: 50 };
  it("is the newest earlier part with the summary that was carried over, and the parts older still", () => {
    const v = earlierPartOf([prev("p2", 200), prev("p1", 100)], creating)!;
    expect(v.nearest.id).toBe("p2");
    expect(v.older.map((p) => p.id)).toEqual(["p1"]);
    expect(v.summary).toBe("## Goal\nship it");
    expect(v.at).toBe(200);
  });
  it("a conversation that was never continued has none; a branch is not an earlier part", () => {
    expect(earlierPartOf([], null)).toBeNull();
    expect(earlierPartOf([prev("b", 5, "branched-from")], creating)).toBeNull();
    expect(earlierPartOf([prev("b", 5, "branched-from"), prev("p1", 4)], creating)!.nearest.id).toBe("p1");
  });
  it("a summary only counts from the replacement that created this session; no record, no summary (the part is still reachable)", () => {
    expect(earlierPartOf([prev("p1", 1)], null)!.summary).toBe("");
    expect(earlierPartOf([prev("p1", 1)], { ...creating, how: "new-session" as never })!.summary).toBe("");
  });
});

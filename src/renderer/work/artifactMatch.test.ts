// Which reply delivers an artifact (the time-window match; S4's exact one is not built). Expected: the rule written in artifactMatch.ts's header, worked by hand with the times below.

import { describe, expect, it } from "vitest";
import type { OpencodeMessage } from "../../shared/types";
import type { ArtifactRow } from "../../shared/workTypes";
import { LAG_MS, NO_ARTIFACTS, SKEW_MS, matchArtifacts, stabilizeArtifacts } from "./artifactMatch";

const T = 1_800_000_000_000;
const msg = (id: string, role: "user" | "assistant", created: number, completed: number | null, body: string | null = "words"): OpencodeMessage =>
  ({ info: { id, sessionID: "s", role, time: { created, ...(completed != null ? { completed } : {}) } }, parts: body == null ? [{ id: `${id}-t`, type: "tool", tool: "read" }] : [{ id: `${id}-t`, type: "text", text: body }] }) as unknown as OpencodeMessage;
const art = (id: string, createdAt: number, over: Partial<ArtifactRow> = {}): ArtifactRow =>
  ({ id, project: "envie", projectName: "Envie", kind: "text", source: "deliver", title: id, action: "copy", createdAt, ready: true, ...over }) as ArtifactRow;
const ids = (m: ReturnType<typeof matchArtifacts>) => [...m].map(([k, v]) => [k, v.map((r) => r.id)]);

describe("matchArtifacts", () => {
  const msgs = [msg("u1", "user", T, null), msg("a1", "assistant", T + 1_000, T + 20_000), msg("u2", "user", T + 600_000, null), msg("a2", "assistant", T + 601_000, T + 610_000)];

  it("an artifact made while a reply was running belongs to that reply", () => {
    expect(ids(matchArtifacts(msgs, [art("x", T + 10_000)]))).toEqual([["a1", ["x"]]]);
  });

  it("an artifact a task made just before its result reached the conversation belongs to the reply that began next", () => {
    expect(ids(matchArtifacts(msgs, [art("x", T + 590_000)]))).toEqual([["a2", ["x"]]]);
  });

  it("tolerates the box's clock and the machine's differing a little", () => {
    expect(ids(matchArtifacts(msgs, [art("x", T + 601_000 + SKEW_MS)]))).toEqual([["a2", ["x"]]]); // made 5 s after a2 began: it was running
    expect(ids(matchArtifacts(msgs, [art("y", T + 601_000 - SKEW_MS)]))).toEqual([["a2", ["y"]]]);
  });

  it("draws nothing for an artifact no reply is near: it stays in Ready and the Artifacts list", () => {
    expect(matchArtifacts(msgs, [art("x", T + 601_000 + 60_000), art("old", T - LAG_MS - 1)]).size).toBe(0); // after a2 finished (and no reply began after it) / long before any reply
  });

  it("only a reply with words of its own can announce something (a tool-only message cannot)", () => {
    const m = [msg("u1", "user", T, null), msg("a1", "assistant", T + 1_000, T + 2_000, null), msg("a2", "assistant", T + 3_000, T + 4_000)];
    expect(ids(matchArtifacts(m, [art("x", T + 500)]))).toEqual([["a2", ["x"]]]);
  });

  it("the earliest reply that fits wins, several artifacts keep their order, and no artifact is placed twice", () => {
    const out = matchArtifacts(msgs, [art("late", T + 15_000), art("early", T + 5_000)]);
    expect(ids(out)).toEqual([["a1", ["early", "late"]]]);
  });

  it("an empty list on either side is the shared empty map", () => {
    expect(matchArtifacts([], [art("x", T)])).toBe(NO_ARTIFACTS);
    expect(matchArtifacts(msgs, [])).toBe(NO_ARTIFACTS);
  });
});

describe("stabilizeArtifacts", () => {
  const msgs = [msg("a1", "assistant", T, T + 10_000)];
  it("hands back the same map while nothing changed, and the same list for a message that did not", () => {
    const first = stabilizeArtifacts(null, matchArtifacts(msgs, [art("x", T + 1_000)]));
    const again = stabilizeArtifacts(first, matchArtifacts(msgs, [art("x", T + 1_000)]));
    expect(again).toBe(first);
  });
  it("replaces a message's list when an artifact on it changed (opened elsewhere)", () => {
    const first = stabilizeArtifacts(null, matchArtifacts(msgs, [art("x", T + 1_000)]));
    const next = stabilizeArtifacts(first, matchArtifacts(msgs, [art("x", T + 1_000, { ready: false, seenAt: T + 2_000 })]));
    expect(next).not.toBe(first);
    expect(next.get("a1")![0].ready).toBe(false);
  });
});

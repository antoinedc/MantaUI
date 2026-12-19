// Which reply delivers an artifact (the time-window match; S4's exact one is not built). Expected: the rule written in artifactMatch.ts's header, worked by hand with the times below.

import { describe, expect, it } from "vitest";
import type { OpencodeMessage } from "../../shared/types";
import type { ArtifactRow } from "../../shared/workTypes";
import { LAG_MS, NO_ARTIFACTS, SKEW_MS, conversationJobIds, isFromConversation, matchArtifacts, stabilizeArtifacts, type Conversation } from "./artifactMatch";

const T = 1_800_000_000_000;
const msg = (id: string, role: "user" | "assistant", created: number, completed: number | null, body: string | null = "words"): OpencodeMessage =>
  ({ info: { id, sessionID: "s", role, time: { created, ...(completed != null ? { completed } : {}) } }, parts: body == null ? [{ id: `${id}-t`, type: "tool", tool: "read" }] : [{ id: `${id}-t`, type: "text", text: body }] }) as unknown as OpencodeMessage;
const art = (id: string, createdAt: number, over: Partial<ArtifactRow> = {}): ArtifactRow =>
  ({ id, project: "envie", projectName: "Envie", kind: "text", source: "deliver", title: id, action: "copy", createdAt, ready: true, sessionId: "s", ...over }) as ArtifactRow;
/** The conversation under test: session "s", and the runs it started. */
const OWN: Conversation = { sessionId: "s", jobIds: new Set(["job_mine"]) };
const ids = (m: ReturnType<typeof matchArtifacts>) => [...m].map(([k, v]) => [k, v.map((r) => r.id)]);

describe("matchArtifacts", () => {
  const msgs = [msg("u1", "user", T, null), msg("a1", "assistant", T + 1_000, T + 20_000), msg("u2", "user", T + 600_000, null), msg("a2", "assistant", T + 601_000, T + 610_000)];

  it("an artifact made while a reply was running belongs to that reply", () => {
    expect(ids(matchArtifacts(msgs, [art("x", T + 10_000)], OWN))).toEqual([["a1", ["x"]]]);
  });

  it("an artifact a task made just before its result reached the conversation belongs to the reply that began next", () => {
    expect(ids(matchArtifacts(msgs, [art("x", T + 590_000)], OWN))).toEqual([["a2", ["x"]]]);
  });

  it("tolerates the box's clock and the machine's differing a little", () => {
    expect(ids(matchArtifacts(msgs, [art("x", T + 601_000 + SKEW_MS)], OWN))).toEqual([["a2", ["x"]]]); // made 5 s after a2 began: it was running
    expect(ids(matchArtifacts(msgs, [art("y", T + 601_000 - SKEW_MS)], OWN))).toEqual([["a2", ["y"]]]);
  });

  it("draws nothing for an artifact no reply is near: it stays in Ready and the Artifacts list", () => {
    expect(matchArtifacts(msgs, [art("x", T + 601_000 + 60_000), art("old", T - LAG_MS - 1)], OWN).size).toBe(0); // after a2 finished (and no reply began after it) / long before any reply
  });

  it("only a reply with words of its own can announce something (a tool-only message cannot)", () => {
    const m = [msg("u1", "user", T, null), msg("a1", "assistant", T + 1_000, T + 2_000, null), msg("a2", "assistant", T + 3_000, T + 4_000)];
    expect(ids(matchArtifacts(m, [art("x", T + 500)], OWN))).toEqual([["a2", ["x"]]]);
  });

  it("the earliest reply that fits wins, several artifacts keep their order, and no artifact is placed twice", () => {
    const out = matchArtifacts(msgs, [art("late", T + 15_000), art("early", T + 5_000)], OWN);
    expect(ids(out)).toEqual([["a1", ["early", "late"]]]);
  });

  it("an empty list on either side is the shared empty map", () => {
    expect(matchArtifacts([], [art("x", T)], OWN)).toBe(NO_ARTIFACTS);
    expect(matchArtifacts(msgs, [], OWN)).toBe(NO_ARTIFACTS);
  });
});

describe("whose artifact it is (made from this conversation), before which reply", () => {
  const msgs = [msg("u1", "user", T, null), msg("a1", "assistant", T + 1_000, T + 20_000)];
  const at = T + 10_000; // the reply was running

  it("keeps an artifact made in this session, and one made by a run this conversation started", () => {
    expect(ids(matchArtifacts(msgs, [art("mine", at, { sessionId: "s" }), art("task", at, { sessionId: "ses_task", jobId: "job_mine" })], OWN))).toEqual([["a1", ["mine", "task"]]]);
  });

  it("drops a scheduled check's report made in the same window, even when its run is one of this conversation's jobs", () => {
    const routine = art("routine", at, { source: "routine", sessionId: "ses_run", jobId: "job_mine" });
    expect(matchArtifacts(msgs, [routine], OWN)).toBe(NO_ARTIFACTS);
    expect(isFromConversation(routine, OWN)).toBe(false);
    // and the real artifact beside it still attaches
    expect(ids(matchArtifacts(msgs, [routine, art("real", at)], OWN))).toEqual([["a1", ["real"]]]);
  });

  it("drops an artifact of another session or another run, and one that says neither (an older box)", () => {
    const other = art("other", at, { sessionId: "ses_someone_else", jobId: "job_theirs" });
    const bare = art("bare", at, { sessionId: undefined });
    expect(matchArtifacts(msgs, [other, bare], OWN)).toBe(NO_ARTIFACTS);
  });

  it("knows its jobs from the store, the finished results, and what the start tools answered (the real job_<uuid> ids)", () => {
    const tool = (name: string, out: string, id: string) => ({ id, type: "tool", tool: name, state: { status: "completed", output: out } });
    const m = [
      { info: { id: "a", role: "assistant" }, parts: [tool("agent_handoff", "Handed to Dev (job job_0a1b2c3d-1111-4222-8333-444455556666). Its result…", "p1"), tool("manta_agent_start_task", 'Started "S" in Envie (task job_0a1b2c3d-1111-4222-8333-777788889999, branch x).', "p2"), tool("read", "job job_not_a_start", "p3")] },
      { info: { id: "b", role: "assistant" }, parts: [{ id: "p4", type: "background-result", jobId: "job_from_result" }] },
    ] as unknown as OpencodeMessage[];
    expect([...conversationJobIds(m, ["job_stored"])].sort()).toEqual(["job_0a1b2c3d-1111-4222-8333-444455556666", "job_0a1b2c3d-1111-4222-8333-777788889999", "job_from_result", "job_stored"]);
  });
});

describe("stabilizeArtifacts", () => {
  const msgs = [msg("a1", "assistant", T, T + 10_000)];
  it("hands back the same map while nothing changed, and the same list for a message that did not", () => {
    const first = stabilizeArtifacts(null, matchArtifacts(msgs, [art("x", T + 1_000)], OWN));
    const again = stabilizeArtifacts(first, matchArtifacts(msgs, [art("x", T + 1_000)], OWN));
    expect(again).toBe(first);
  });
  it("replaces a message's list when an artifact on it changed (opened elsewhere)", () => {
    const first = stabilizeArtifacts(null, matchArtifacts(msgs, [art("x", T + 1_000)], OWN));
    const next = stabilizeArtifacts(first, matchArtifacts(msgs, [art("x", T + 1_000, { ready: false, seenAt: T + 2_000 })], OWN));
    expect(next).not.toBe(first);
    expect(next.get("a1")![0].ready).toBe(false);
  });
});

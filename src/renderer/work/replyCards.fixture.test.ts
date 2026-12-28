// The words and the matching the phone ports (ArtifactMatch.swift, RoutineCardModels.swift): both sides read the same files.

import { describe, expect, it } from "vitest";
import matchFixture from "../../shared/artifactMatch.fixture.json";
import routineFixture from "../../shared/routineCard.fixture.json";
import type { OpencodeMessage } from "../../shared/types";
import type { ArtifactRow } from "../../shared/workTypes";
import type { RoutineNotify, RoutineRun } from "../../shared/routines";
import { cadenceText, memoryLineCount, tellMeLabel, tildePath } from "../routinesView";
import { conversationJobIds, matchArtifacts } from "./artifactMatch";
import { runDetail, runLabel } from "./schedulesView";

describe("shared artifact matching fixture", () => {
  it.each(matchFixture.cases)("$name", (c) => {
    const messages = c.messages as unknown as OpencodeMessage[];
    const jobIds = conversationJobIds(messages, (c as { storedJobIds?: string[] }).storedJobIds ?? []);
    const got = matchArtifacts(messages, c.rows as unknown as ArtifactRow[], { sessionId: matchFixture.sessionId, jobIds });
    expect(Object.fromEntries([...got].map(([k, v]) => [k, v.map((r) => r.id)]))).toEqual(c.expected);
  });
});

describe("shared routine words fixture", () => {
  it("words a schedule", () => {
    for (const [cron, words] of routineFixture.cadence) expect(cadenceText(cron, "at"), cron).toBe(words);
  });
  it("words the rest of the card", () => {
    for (const [n, words] of routineFixture.tellMe) expect(tellMeLabel(n as RoutineNotify)).toBe(words);
    for (const [text, lines] of routineFixture.memoryLines) expect(memoryLineCount(text as string)).toBe(lines);
    for (const [path, short] of routineFixture.tildePath) expect(tildePath(path)).toBe(short);
  });
  it("words a run", () => {
    for (const c of routineFixture.runs) {
      const run = { notes: [], report: null, error: null, question: null, ...c.run } as unknown as RoutineRun;
      expect(runLabel(run)).toBe(c.label);
      expect(runDetail(run)).toBe(c.detail);
    }
  });
});

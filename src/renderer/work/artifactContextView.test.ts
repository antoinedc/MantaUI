// An artifact's Context panel as words (UI build plan P3: A3.3, row 7): the box's written text, or its agent's own words when none was written.

import { describe, expect, it } from "vitest";
import type { ArtifactGet } from "../../shared/workTypes";
import { contextView, sourceWords } from "./artifactContextView";
import { art } from "./homeFixtures";
import { availabilityNote, expiredNote } from "./readyView";

const NOW = new Date(2026, 11, 18, 10, 15).getTime();
const base = (over: Partial<ArtifactGet> = {}): ArtifactGet => ({ row: art({ preview: "What changed: …" }), body: "the whole text", context: null, availability: "available", ...over });
const written = { what: "The notes.", why: "You asked.", request: { quote: "write them", messageRef: "msg_1" }, whatToDo: "Paste them.", nextWaits: "Nothing waits." };

describe("contextView", () => {
  it("written: what and why in one paragraph, the request, what to do, what waits, and who wrote it from what", () => {
    const v = contextView(base({ context: { state: "written", stale: false, writtenAt: new Date(2026, 11, 18, 9, 58).getTime(), sources: [{ kind: "artifact", ref: "a", at: null }, { kind: "item-events", ref: "i", at: null }, { kind: "run-report", ref: "j", at: null }], text: written } }), NOW);
    expect(v.what).toBe("The notes. You asked.");
    expect(v.request).toEqual({ quote: "write them", messageRef: "msg_1" });
    expect(v.todo).toBe("Paste them.");
    expect(v.waits).toBe("Nothing waits.");
    expect(v.own).toBeNull();
    expect(v.foot).toMatch(/^Written by Manta today at .* from the artifact, the task’s history and the agent’s report\.$/);
    expect(v.stale).toBe(false);
  });

  it("a part the box left out is absent, not an empty heading", () => {
    const v = contextView(base({ context: { state: "written", stale: true, writtenAt: null, sources: [], text: { what: "The notes.", why: "", request: null, whatToDo: "" } } }), NOW);
    expect(v).toMatchObject({ what: "The notes.", request: null, todo: null, waits: null, foot: "Written by Manta.", stale: true });
  });

  it("not written (pending, or no block): the agent's own words, the row's preview first, else the start of the body, cut at 300 characters", () => {
    expect(contextView(base({ context: { state: "pending", text: null, sources: [], writtenAt: null, stale: false } }), NOW)).toMatchObject({ what: null, own: "What changed: …", foot: null });
    expect(contextView(base({ row: art({ preview: undefined }) }), NOW).own).toBe("the whole text");
    expect(contextView(base({ row: art({ preview: undefined }), body: "x".repeat(400) }), NOW).own).toBe(`${"x".repeat(300)}…`);
    expect(contextView(base({ row: art({ preview: undefined }), body: null }), NOW).own).toBeNull();
  });

  it("only the agent's own words were kept: the box's, ahead of the preview", () => {
    expect(contextView(base({ context: { state: "fallback", text: { agentOwn: "The agent said this." }, sources: [], writtenAt: null, stale: false } }), NOW).own).toBe("The agent said this.");
    expect(contextView(base({ context: { state: "fallback", text: { agentOwn: null }, sources: [], writtenAt: null, stale: false } }), NOW).own).toBe("What changed: …");
  });
});

describe("sourceWords", () => {
  it("names each kind once in words, in the order given; a kind it has no words for is left out", () => {
    expect(sourceWords([{ kind: "request", ref: "r", at: null }, { kind: "message", ref: "m", at: null }, { kind: "request", ref: "r2", at: null }, { kind: "mystery", ref: "x", at: null }])).toBe("the request and your messages");
    expect(sourceWords([{ kind: "item-events", ref: "i", at: null }])).toBe("the task’s history");
    expect(sourceWords([])).toBe("");
  });
});

describe("availability", () => {
  it("a link or file past its time says so; a text or report has no expiry; one not yet expired says nothing", () => {
    expect(expiredNote({ kind: "link", expiresAt: NOW - 1 }, NOW)).toBe("This link has expired.");
    expect(expiredNote({ kind: "file", expiresAt: NOW - 1 }, NOW)).toBe("This file has expired.");
    expect(expiredNote({ kind: "text", expiresAt: NOW - 1 }, NOW)).toBeNull();
    expect(expiredNote({ kind: "link", expiresAt: NOW + 1 }, NOW)).toBeNull();
    expect(expiredNote({ kind: "link" }, NOW)).toBeNull();
  });

  it("the box's availability in a sentence, null when it can be used", () => {
    expect(availabilityNote("link", "expired")).toBe("This link has expired.");
    expect(availabilityNote("report", "missing")).toBe("The report isn’t there any more.");
    expect(availabilityNote("file", "available")).toBeNull();
  });
});

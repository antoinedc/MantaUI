// @vitest-environment jsdom
//
// The compact artifact card under the reply that delivers it (P6 part 2, row 15): drawn from `artifacts:all {projects:[slug]}` matched by the time window (artifactMatch.ts), reusing `ArtifactRow`
// (one primary action, no project pill, no Dismiss), only in a project's conversation with the switch on. Expected: the plan's row 15 and the mockup's `.achat`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { OpencodeMessage } from "../../shared/types";
import type { ArtifactRow } from "../../shared/workTypes";
import { Transcript } from "../Transcript";
import { mount, resetStore, type Harness } from "../testHarness";
import { resetGroupExpansion } from "../toolGroupExpansion";
import { viewed } from "../testRunViews";
import { clearSwitch, domOf, installWithSwitch, openAsProject, projectApi, resetTranscriptMotion, transcriptProps as bareProps } from "./conversationTestSupport";
import { resetTaskRefsForTest } from "./chatRefs";

const T = 1_800_000_000_000;
const user = (id: string, body: string, t: number): OpencodeMessage => ({ info: { id, sessionID: "s1", role: "user", time: { created: t } }, parts: [{ id: `${id}-t`, messageID: id, type: "text", text: body }] }) as unknown as OpencodeMessage;
const reply = (id: string, body: string, t: number): OpencodeMessage => ({ info: { id, sessionID: "s1", role: "assistant", time: { created: t, completed: t + 2_000 } }, parts: [{ id: `${id}-t`, messageID: id, type: "text", text: body }] }) as unknown as OpencodeMessage;
const NOTES: ArtifactRow = { id: "art_1", project: "envie", projectName: "Envie", kind: "text", source: "deliver", title: "TestFlight “What to test” notes, build 0.9.14", action: "copy", createdAt: T + 100_000, ready: true, sessionId: "s1", agent: "dev", agentName: "Dev", model: null };
const CONVO = [user("u1", "also mac is now up", T), reply("a1", "Thanks. The iOS build passed; the tester notes are ready.", T + 99_000)];

let h: Harness | null = null;
beforeEach(() => {
  resetStore();
  resetGroupExpansion();
  resetTranscriptMotion();
  resetTaskRefsForTest();
});
afterEach(() => {
  h?.unmount();
  h = null;
  clearSwitch();
});

const { q } = domOf(() => h);
const settle = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await h!.flush();
};
async function show(on: boolean, api: Record<string, unknown>, messages = CONVO) {
  await installWithSwitch(on, { ...projectApi("envie"), ...api });
  await openAsProject("envie");
  h = mount(<Transcript {...bareProps(viewed(messages), false)} />);
  await settle();
}

describe("the artifact card under the reply that delivers it", () => {
  it("is drawn under that reply, with its one primary action, no project pill and no way to dismiss it", async () => {
    await show(true, { artifactsAll: () => Promise.resolve({ rows: [NOTES], nextCursor: null, counts: { byProject: {}, byKind: {} } }) });
    const card = q(".wm-chatart")!;
    expect(card).not.toBeNull();
    // in the same transcript row as the reply it follows
    expect(card.closest(".wm-chatarts")!.parentElement!.querySelector("[data-message-id]")!.getAttribute("data-message-id")).toBe("a1");
    expect(card.textContent).toContain("TestFlight “What to test” notes, build 0.9.14");
    expect(card.textContent).toContain("Dev"); // who made it
    expect(card.querySelectorAll("button.wm-abtn")).toHaveLength(1);
    expect(card.querySelector("button.wm-abtn")!.textContent).toBe("Copy");
    expect(card.querySelector(".wm-aproj")).toBeNull(); // the conversation is the project's
    expect(card.querySelector(".wm-adis")).toBeNull(); // no Dismiss, and no slot for one
  });

  it("its primary does what it says and is followed by marking it seen (Copy: the text reaches the clipboard, then artifacts:seen)", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const artifactsSeen = vi.fn(() => Promise.resolve({ ok: true, row: NOTES }));
    await show(true, {
      artifactsAll: () => Promise.resolve({ rows: [NOTES], nextCursor: null, counts: { byProject: {}, byKind: {} } }),
      artifactsGet: () => Promise.resolve({ row: NOTES, body: "Build 0.9.14: sign in, open a reel.", context: null, availability: "available" }),
      artifactsSeen,
    });
    await act(async () => q(".wm-chatart button.wm-abtn")!.click());
    expect(writeText).toHaveBeenCalledWith("Build 0.9.14: sign in, open a reel.");
    expect(artifactsSeen).toHaveBeenCalledWith({ id: "art_1" });
    expect(q(".wm-chatart .wm-anote")!.textContent).toBe("Copied to the clipboard.");
  });

  it("draws nothing for an artifact no reply is near, nor with the switch off, nor in a conversation that is not the project's", async () => {
    await show(true, { artifactsAll: () => Promise.resolve({ rows: [{ ...NOTES, createdAt: T + 3 * 3_600_000 }], nextCursor: null, counts: { byProject: {}, byKind: {} } }) });
    expect(q(".wm-chatart")).toBeNull();
    h!.unmount();
    const withIt = { artifactsAll: () => Promise.resolve({ rows: [NOTES], nextCursor: null, counts: { byProject: {}, byKind: {} } }) };
    await show(false, withIt);
    expect(q(".wm-chatart")).toBeNull();
    h!.unmount();
    await installWithSwitch(true, { ...projectApi("envie"), ...withIt });
    await openAsProject("envie", "another-session"); // the project's own conversation is another one
    h = mount(<Transcript {...bareProps(viewed(CONVO), false)} />);
    await settle();
    expect(q(".wm-chatart")).toBeNull();
  });

  it("does not hang a scheduled check's report under the reply made in the same minute, nor an artifact of another session", async () => {
    const rows = [
      { ...NOTES, id: "art_routine", title: "Weekly check report", source: "routine", jobId: "job_check", sessionId: "ses_run" },
      { ...NOTES, id: "art_other", title: "Someone else's notes", sessionId: "ses_other" },
    ];
    await show(true, { artifactsAll: () => Promise.resolve({ rows, nextCursor: null, counts: { byProject: {}, byKind: {} } }) });
    expect(q(".wm-chatart")).toBeNull();
  });

  it("asks the box only for this project's artifacts, and not at all with the switch off", async () => {
    const artifactsAll = vi.fn(() => Promise.resolve({ rows: [], nextCursor: null, counts: { byProject: {}, byKind: {} } }));
    await show(true, { artifactsAll });
    expect(artifactsAll).toHaveBeenCalledWith(expect.objectContaining({ projects: ["envie"] }));
    h!.unmount();
    artifactsAll.mockClear();
    await show(false, { artifactsAll });
    expect(artifactsAll).not.toHaveBeenCalled();
  });
});

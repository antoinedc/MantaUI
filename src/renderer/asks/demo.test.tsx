// @vitest-environment jsdom
// The demo's example data (`?demo&desktop&state=asks`), drawn by a real <Transcript>: every part of the screen has an example.
import { act } from "react";
import { describe, expect, it } from "vitest";
import { demoAsksApi, demoAsksTranscript } from "../api/demoAsks";
import { demoActiveSessionId } from "../api/demoFixture";
import { installMockApi, mount, resetStore } from "../testHarness";
import { Transcript } from "../Transcript";
import { viewed } from "../testRunViews";
import { resetTranscriptMotion, transcriptProps } from "../work/conversationTestSupport";

const draw = (sessionId: string, over: Parameters<typeof transcriptProps>[2]) => {
  resetStore();
  resetTranscriptMotion();
  installMockApi({});
  return mount(<Transcript {...transcriptProps(viewed(demoAsksTranscript(sessionId)), false, { sessionId, ...over })} />);
};

describe("the demo's asks", () => {
  it("has, in the main conversation, two Following on one message, one Added to, a quiet line and a finish sentence", async () => {
    const list = await demoAsksApi.asksList({ project: "envie" });
    if (!list.enabled) throw new Error("off");
    const h = draw(demoActiveSessionId, { asks: { lines: list.asks, filed: list.filed, finishes: list.finishes, open: () => {} } });
    const refs = [...h.container.querySelectorAll(".asks-ref")].map((e) => e.textContent!);
    expect(refs.filter((r) => r.startsWith("Following"))).toHaveLength(3);
    expect(refs.filter((r) => r.startsWith("Added to"))).toHaveLength(1);
    expect(h.container.querySelectorAll(".asks-quiet")).toHaveLength(1);
    expect(h.container.textContent).toContain("The new prices went to every owner.");
    h.unmount();
  });

  it("has a running line with a finished and a running step, a way back and what Manta passed on; the runs have their conversations", async () => {
    const list = await demoAsksApi.asksList({ project: "envie" });
    if (!list.enabled) throw new Error("off");
    const line = list.asks.find((a) => a.state === "running")!;
    expect(line.runs.map((r) => r.state)).toEqual(["done", "running"]);
    const jobs = await demoAsksApi.delegateList();
    for (const run of line.runs) expect(demoAsksTranscript(jobs.find((j) => j.id === run.id)!.childSessionID!)).toHaveLength(1);
    const h = draw(line.open.sessionId, { insideLine: { line, show: () => {} } });
    await act(async () => {});
    expect([...h.container.querySelectorAll("button")].map((b) => b.textContent)).toEqual(expect.arrayContaining(["What Manta passed on", "Show in the conversation", ...line.runs.map((r) => r.line)]));
    h.unmount();
  });

  // as the app reads it: no stamping by the test, the demo's messages must come as a box sends them
  it("folds a finished reply's tool calls into the steps line, with no tool card", async () => {
    const list = await demoAsksApi.asksList({ project: "envie" });
    if (!list.enabled) throw new Error("off");
    const line = list.asks.find((a) => a.state === "running")!;
    resetStore();
    resetTranscriptMotion();
    installMockApi({});
    const h = mount(<Transcript {...transcriptProps(viewed(demoAsksTranscript(line.open.sessionId)), false, { sessionId: line.open.sessionId, insideLine: { line, show: () => {} } })} />);
    await act(async () => {});
    expect(h.container.textContent).not.toMatch(/agent_?start_?task/i);
    expect(h.container.querySelectorAll(".wm-steps-line")).toHaveLength(1);
    h.unmount();
  });

  it("says Dropped, not Done, after Drop", async () => {
    await demoAsksApi.opencodePrompt("ses_import", "Drop this one");
    const list = await demoAsksApi.asksList({ project: "envie" });
    if (!list.enabled) throw new Error("off");
    const line = list.asks.find((a) => a.open.sessionId === "ses_import")!;
    expect(line).toMatchObject({ state: "earlier", dropped: true });
  });
});

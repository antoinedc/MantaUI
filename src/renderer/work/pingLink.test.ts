// @vitest-environment jsdom
//
// P9: where a ping leads (UI build plan row 25). A decision to its card on Home; an artifact to its Context panel; a failure to the task's panel. A link that can't be followed says why.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openArtifactContext } from "./artifactPanelStore";
import { openWorkItem } from "./taskPanelStore";
import { openPing, revealDecisionCard } from "./pingLink";
import { setRoutineReportOpener } from "./routineReportStore";

vi.mock("./artifactPanelStore", () => ({ openArtifactContext: vi.fn() }));
vi.mock("./taskPanelStore", () => ({ openWorkItem: vi.fn() }));

const deps = () => ({ goHome: vi.fn(), openProject: vi.fn(), report: vi.fn() });
const row = { id: "art_1", project: "envie", projectName: "Envie", kind: "text", source: "deliver", title: "TestFlight notes", action: "copy", createdAt: 1, ready: true };

beforeEach(() => {
  (window as unknown as { api: unknown }).api = { artifactsGet: vi.fn(async () => ({ row, body: "x", context: null, availability: "available" })) };
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("openPing", () => {
  it("a decision goes Home and brings its card into view", () => {
    document.body.innerHTML = '<article data-testid="wm-decision" data-key="question:sq_1"></article>';
    const card = document.querySelector("article") as HTMLElement;
    card.scrollIntoView = vi.fn();
    const d = deps();
    void openPing({ kind: "decision", key: "question:sq_1" }, "envie", d);
    expect(d.goHome).toHaveBeenCalledTimes(1);
    return new Promise<void>((done) => requestAnimationFrame(() => {
      expect(card.scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
      expect(document.activeElement).toBe(card);
      done();
    }));
  });

  it("brings Home's card into view, not the copy a line's hidden conversation holds", () => {
    const copy = '<article data-testid="wm-decision" data-key="wait:itm_1:3"></article>';
    document.body.innerHTML = `<div data-asks-region>${copy}</div>${copy}`;
    const [inLine, home] = [...document.querySelectorAll("article")] as HTMLElement[];
    inLine.scrollIntoView = vi.fn();
    home.scrollIntoView = vi.fn();
    revealDecisionCard("wait:itm_1:3", { raf: (cb) => cb(), now: () => 0 });
    expect(home.scrollIntoView).toHaveBeenCalled();
    expect(inLine.scrollIntoView).not.toHaveBeenCalled();
  });

  it("a ping that counts several decisions just goes Home", () => {
    const d = deps();
    void openPing({ kind: "decision", key: null }, "envie", d);
    expect(d.goHome).toHaveBeenCalledTimes(1);
  });

  it("an artifact opens its Context panel", async () => {
    const open = vi.mocked(openArtifactContext);
    const d = deps();
    await openPing({ kind: "artifact", id: "art_1" }, "envie", d);
    expect(window.api.artifactsGet).toHaveBeenCalledWith({ id: "art_1" });
    expect(open).toHaveBeenCalledWith(row);
    expect(d.report).not.toHaveBeenCalled();
  });

  describe("a routine's report", () => {
    const report = { ...row, kind: "report", source: "routine", action: "read", runId: "pulse53", routineId: "rondapuls" };
    let opened: unknown[] = [];
    let off: () => void = () => {};
    beforeEach(() => {
      opened = [];
      off = setRoutineReportOpener((r) => opened.push(r));
      (window.api as unknown as { artifactsGet: unknown; artifactsSeen: unknown }).artifactsGet = vi.fn(async () => ({ row: report, body: "x", context: null, availability: "available" }));
      (window.api as unknown as { artifactsSeen: unknown }).artifactsSeen = vi.fn(async () => ({ ok: true, row: report }));
    });
    afterEach(() => off());

    it("opens the run's page, not the Context panel, and has the box mark the row seen", async () => {
      const d = deps();
      await openPing({ kind: "artifact", id: "art_1" }, "ronda", d);
      expect(opened).toEqual([{ routineId: "rondapuls", runId: "pulse53" }]);
      expect(vi.mocked(openArtifactContext)).not.toHaveBeenCalled();
      expect((window.api as unknown as { artifactsSeen: ReturnType<typeof vi.fn> }).artifactsSeen).toHaveBeenCalledWith({ id: "art_1" });
      expect(d.report).not.toHaveBeenCalled();
    });

    it("a box that won't mark it seen: the page is open, and the person is told it stays in Ready", async () => {
      (window.api as unknown as { artifactsSeen: unknown }).artifactsSeen = vi.fn(async () => { throw new Error("no route to the box"); });
      const d = deps();
      await openPing({ kind: "artifact", id: "art_1" }, "ronda", d);
      expect(opened).toHaveLength(1);
      expect(d.report).toHaveBeenCalledWith("The report is open, but it couldn’t be cleared from Ready: no route to the box.");
    });

    it("with nothing to open the page in, it is the Context panel, as before", async () => {
      off();
      const d = deps();
      await openPing({ kind: "artifact", id: "art_1" }, "ronda", d);
      expect(vi.mocked(openArtifactContext)).toHaveBeenCalledWith(report);
    });
  });

  it("an artifact that can't be read says why, and opens nothing", async () => {
    (window.api as unknown as { artifactsGet: unknown }).artifactsGet = vi.fn(async () => { throw new Error("Artifact not found"); });
    const open = vi.mocked(openArtifactContext);
    const d = deps();
    await openPing({ kind: "artifact", id: "art_gone" }, "envie", d);
    expect(open).not.toHaveBeenCalled();
    expect(d.report).toHaveBeenCalledWith("Couldn’t open the artifact: Artifact not found.");
  });

  it("a failure opens the task's panel", async () => {
    const open = vi.mocked(openWorkItem);
    await openPing({ kind: "failure", itemId: "itm_9", number: 12, runId: "job_1" }, "ronda", deps());
    expect(open).toHaveBeenCalledWith({ item: "itm_9", project: "ronda", number: 12 });
  });

  it("a failure with only a number opens that task of the project", async () => {
    const open = vi.mocked(openWorkItem);
    await openPing({ kind: "failure", itemId: null, number: 12, runId: "job_1" }, "ronda", deps());
    expect(open).toHaveBeenCalledWith({ item: 12, project: "ronda", number: 12 });
  });

  it("a failure of no task opens the project's page, or Home when there is none", async () => {
    const a = deps();
    await openPing({ kind: "failure", itemId: null, number: null, runId: "j" }, "ronda", a);
    expect(a.openProject).toHaveBeenCalledWith("ronda");
    const b = deps();
    await openPing({ kind: "failure", itemId: null, number: null, runId: "j" }, null, b);
    expect(b.goHome).toHaveBeenCalled();
  });

  it("a ping with no target goes Home", async () => {
    const d = deps();
    await openPing(null, null, d);
    expect(d.goHome).toHaveBeenCalledTimes(1);
  });
});

describe("revealDecisionCard", () => {
  it("waits for Home to draw, then gives up after 2.5 s without an error", () => {
    let t = 0;
    const frames: Array<() => void> = [];
    revealDecisionCard("question:late", { raf: (cb) => frames.push(cb), now: () => t });
    frames.shift()!(); // not drawn yet
    expect(frames).toHaveLength(1);
    t = 3000;
    frames.shift()!();
    expect(frames).toHaveLength(0);
  });
});

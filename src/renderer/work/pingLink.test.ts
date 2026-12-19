// @vitest-environment jsdom
//
// P9: where a ping leads (UI build plan row 25). A decision to its card on Home; an artifact to its Context panel; a failure to the task's panel. A link that can't be followed says why.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openArtifactContext } from "./artifactPanelStore";
import { openWorkItem } from "./taskPanelStore";
import { openPing, revealDecisionCard } from "./pingLink";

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

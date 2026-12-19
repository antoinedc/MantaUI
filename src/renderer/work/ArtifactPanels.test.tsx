// @vitest-environment jsdom
//
// The artifact Context panel and the Read panel (UI build plan P3: A3.3, rows 7 and 8; round 7 §3.4, 7b): the title of an artifact opens its Context (one `artifacts:get`, no seen mark, no
// model call), a link or file that can't be used says so, "Show in conversation" and "Open #n" are drawn only where they can work, and Read shows the report.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ArtifactGet, ArtifactRow, ContextBlock, ArtifactContextText } from "../../shared/workTypes";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { ArtifactPanels } from "./ArtifactPanels";
import { closeArtifactContext, closeArtifactRead, openArtifactContext, openArtifactRead } from "./artifactPanelStore";
import { installDialogShim } from "./dialogShim";
import { art } from "./homeFixtures";
import { itemData } from "./projectFixtures";
import { closeWorkItem } from "./taskPanelStore";
import { WorkTaskPanel } from "./TaskPanel";

beforeAll(installDialogShim);

const ROW: ArtifactRow = art({ id: "art_1", itemId: "itm_212", number: 212, title: "TestFlight “What to test” notes", preview: "What changed: Places now show “Closed”…", size: 48_000, createdAt: Date.now() - 60_000 });
const TEXT: ArtifactContextText = {
  what: "The “What to test” notes for TestFlight build 0.9.14.",
  why: "You asked for notes to paste into TestFlight after #212 shipped.",
  request: { quote: "write the testflight notes", messageRef: "msg_1" },
  whatToDo: "Copy it into TestFlight’s “What to test” field.",
};
const written = (over: Partial<ContextBlock<ArtifactContextText>> = {}): ContextBlock<ArtifactContextText> => ({
  state: "written", stale: false, writtenAt: Date.now() - 5 * 60_000, sources: [{ kind: "request", ref: "req_1", at: null }, { kind: "item-events", ref: "itm_212", at: null }, { kind: "request", ref: "req_1", at: null }], text: TEXT, ...over,
});
const got = (over: Partial<ArtifactGet> = {}): ArtifactGet => ({ row: ROW, body: "What changed: …", context: written(), availability: "available", ...over });

describe("the artifact panels", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const onShowWhere = vi.fn(() => Promise.resolve());

  beforeEach(() => {
    resetStore();
    onShowWhere.mockClear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeArtifactContext();
    closeArtifactRead();
    closeWorkItem();
  });

  const mountPanels = async (overrides: Record<string, unknown> = {}, absent: string[] = []) => {
    ({ api } = installMockApi(
      {
        artifactsGet: () => Promise.resolve(got()),
        artifactsSeen: () => Promise.resolve({ ok: true, row: ROW }),
        workItem: () => Promise.resolve(itemData({ header: { pill: "running", startedFrom: { requestId: "req_1", sessionId: "ses_envie", messageId: "msg_1" } } })),
        ...overrides,
      },
      { absent },
    ));
    h = mount(
      <>
        <ArtifactPanels onShowWhere={onShowWhere as never} />
        <WorkTaskPanel onShowWhere={onShowWhere as never} />
      </>,
    );
    await h.flush();
  };
  const show = async (row: ArtifactRow = ROW) => {
    await act(async () => void openArtifactContext(row));
    await h!.flush();
    await h!.flush();
  };
  const ctx = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-artifact-context"]')!;
  const read = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-artifact-read"]')!;
  const press = async (el: HTMLElement | undefined) => {
    await act(async () => void el!.click());
    await h!.flush();
    await h!.flush();
  };
  const button = (root: ParentNode, name: string | RegExp) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => (typeof name === "string" ? b.textContent === name : name.test(b.textContent ?? "")));
  const headings = () => [...ctx().querySelectorAll("h2")].map((e) => e.textContent);

  describe("A3.3 Context", () => {
    it("is closed until an artifact is named, and opens on it: one artifacts:get, nothing marked seen", async () => {
      await mountPanels();
      expect(ctx().hasAttribute("open")).toBe(false);
      await show();
      expect(ctx().hasAttribute("open")).toBe(true);
      expect(api.calls.artifactsGet).toHaveLength(1);
      expect(api.calls.artifactsGet[0]).toEqual([{ id: "art_1" }]); // no markSeen: opening a panel is not acting on the artifact
      expect(api.calls.artifactsSeen ?? []).toHaveLength(0);
    });

    it("says what it is, the request it answers, what to do, and where the words came from; the heading is the title, with its pill and the row's own line", async () => {
      await mountPanels();
      await show();
      expect(ctx().querySelector("h1")!.textContent).toBe("TestFlight “What to test” notes");
      expect(ctx().querySelector(".wm-pill")!.textContent).toBe("Context");
      expect(ctx().querySelector(".wm-sheet-sub")!.textContent).toMatch(/^Text to paste · 47 KB · Dev with .* today at /);
      expect(headings()).toEqual(["What it is and why it was made", "The request it answers", "What to do with it"]);
      expect(ctx().textContent).toContain("The “What to test” notes for TestFlight build 0.9.14. You asked for notes to paste into TestFlight after #212 shipped.");
      expect(ctx().textContent).toContain("“write the testflight notes”");
      expect(ctx().textContent).toContain("Copy it into TestFlight’s “What to test” field.");
      expect(ctx().textContent).toMatch(/Written by Manta today at .* from the request and the task’s history\./);
    });

    it("a context written before the task moved on says so", async () => {
      await mountPanels({ artifactsGet: () => Promise.resolve(got({ context: written({ stale: true }) })) });
      await show();
      expect(ctx().textContent).toContain("The task has moved on since.");
    });

    it("nothing written yet: the agent's own words, under their own label, and none of the written sections", async () => {
      await mountPanels({ artifactsGet: () => Promise.resolve(got({ context: { state: "pending", text: null, sources: [], writtenAt: null, stale: false } })) });
      await show();
      expect(headings()).toEqual(["The agent’s own words"]);
      expect(ctx().textContent).toContain("What changed: Places now show “Closed”…");
      expect(ctx().textContent).not.toContain("Written by Manta");
    });

    it("the box kept only the agent's own words: those", async () => {
      await mountPanels({ artifactsGet: () => Promise.resolve(got({ context: { state: "fallback", text: { agentOwn: "Reel status page. It has expired." }, sources: [], writtenAt: null, stale: false } })) });
      await show();
      expect(headings()).toEqual(["The agent’s own words"]);
      expect(ctx().textContent).toContain("Reel status page. It has expired.");
    });

    it("an expired link or file shows its availability under the heading; a missing one says it isn't there", async () => {
      const link = art({ id: "art_l", kind: "link", action: "open", url: "https://example.test/x", title: "Map mockup" });
      await mountPanels({ artifactsGet: () => Promise.resolve(got({ row: link, availability: "expired", context: null })) });
      await show(link);
      expect(ctx().querySelector(".wm-cx-gone")!.textContent).toBe("This link has expired.");
      closeArtifactContext();
      h!.unmount();
      const file = art({ id: "art_f", kind: "file", action: "download", title: "Templates" });
      await mountPanels({ artifactsGet: () => Promise.resolve(got({ row: file, availability: "expired", context: null })) });
      await show(file);
      expect(ctx().querySelector(".wm-cx-gone")!.textContent).toBe("This file has expired.");
      closeArtifactContext();
      h!.unmount();
      const report = art({ id: "art_r", kind: "report", action: "read", title: "Findings" });
      await mountPanels({ artifactsGet: () => Promise.resolve(got({ row: report, availability: "missing", body: null, context: null })) });
      await show(report);
      expect(ctx().querySelector(".wm-cx-gone")!.textContent).toBe("The report isn’t there any more.");
    });

    it("an available artifact has no availability line", async () => {
      await mountPanels();
      await show();
      expect(ctx().querySelector(".wm-cx-gone")).toBeNull();
    });

    it("a read that failed is one calm line with Retry", async () => {
      let fail = true;
      await mountPanels({ artifactsGet: () => (fail ? Promise.reject(new Error("no route to the box")) : Promise.resolve(got())) });
      await show();
      expect(ctx().querySelector('[role="alert"]')!.textContent).toContain("Couldn’t load this artifact’s context.");
      fail = false;
      await press(button(ctx(), "Retry"));
      expect(headings()).toContain("What to do with it");
    });
  });

  describe("Show in conversation and Open #n", () => {
    it("Show in conversation opens the conversation the task started in, at the message the request was quoted from, and closes the panel", async () => {
      await mountPanels();
      await show();
      await press(button(ctx(), "Show in conversation"));
      expect(onShowWhere).toHaveBeenCalledWith("envie", { sessionId: "ses_envie", messageId: "msg_1" });
      expect(ctx().hasAttribute("open")).toBe(false);
    });

    it("it says why when the conversation can't be opened, and stays", async () => {
      onShowWhere.mockImplementationOnce(() => Promise.reject(new Error("Couldn’t open the conversation: it isn’t open any more.")));
      await mountPanels();
      await show();
      await press(button(ctx(), "Show in conversation"));
      expect(ctx().querySelector('[role="alert"]')!.textContent).toBe("Couldn’t open the conversation: it isn’t open any more.");
      expect(ctx().hasAttribute("open")).toBe(true);
    });

    it("it is not drawn when the task started from another message, when the artifact has no task, or when there is no way to ask", async () => {
      await mountPanels({ workItem: () => Promise.resolve(itemData({ header: { pill: "running", startedFrom: { requestId: "req_1", sessionId: "ses_envie", messageId: "msg_other" } } })) });
      await show();
      expect(button(ctx(), "Show in conversation")).toBeUndefined();
      closeArtifactContext();
      h!.unmount();
      const noTask: ArtifactRow = { ...ROW, itemId: undefined, number: undefined };
      await mountPanels({ artifactsGet: () => Promise.resolve(got({ row: noTask })) });
      await show(noTask);
      expect(button(ctx(), "Show in conversation")).toBeUndefined();
      expect(button(ctx(), /^Open /)).toBeUndefined();
      closeArtifactContext();
      h!.unmount();
      await mountPanels({}, ["workItem"]);
      await show();
      expect(button(ctx(), "Show in conversation")).toBeUndefined();
      expect(ctx().textContent).toContain("What to do with it");
    });

    it("Open #212 closes the Context and opens that task's panel", async () => {
      await mountPanels();
      await show();
      await press(button(ctx(), "Open #212"));
      expect(ctx().hasAttribute("open")).toBe(false);
      const task = document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-task-panel"]')!;
      expect(task.hasAttribute("open")).toBe(true);
      expect(api.calls.workItem.at(-1)![0]).toEqual({ item: "itm_212", project: "envie" });
    });
  });

  describe("Read", () => {
    it("shows the report under its title and the row's own line", async () => {
      await mountPanels();
      await act(async () => void openArtifactRead({ title: "Reader timeouts: round 2 findings", subtitle: "Tech lead with Opus 5.5 today at 9:58 AM", body: "About 1 in 10 profile reads stall." }));
      await h!.flush();
      expect(read().hasAttribute("open")).toBe(true);
      expect(read().querySelector("h1")!.textContent).toBe("Reader timeouts: round 2 findings");
      expect(read().querySelector(".wm-sheet-sub")!.textContent).toBe("Tech lead with Opus 5.5 today at 9:58 AM");
      expect(read().querySelector(".wm-sheet-body")!.textContent).toBe("About 1 in 10 profile reads stall.");
      expect(ctx().hasAttribute("open")).toBe(false);
    });

    it("closes with ×", async () => {
      await mountPanels();
      await act(async () => void openArtifactRead({ title: "T", subtitle: "", body: "b" }));
      await press(read().querySelector<HTMLElement>(".wm-sheet-x")!);
      expect(read().hasAttribute("open")).toBe(false);
    });
  });
});

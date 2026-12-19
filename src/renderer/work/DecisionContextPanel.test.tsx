// @vitest-environment jsdom
//
// The decision Context panel (UI build plan P4: A4.1, row 7; round 5 §5): the question of a decision card opens its Context, through the box's `needs:context` and nothing else (no model call is
// possible from the client); a `fallback` or `stale` text shows its label as returned; a decision that is still pending shows the agent's own words calmly and fills in when the box says it
// is written. The question is a button only where the box can read a context (capability `needs-context-1`, the call, a key); otherwise it is plain text.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { NeedsYou } from "../../shared/types";
import type { NeedsContext, QuestionContextText } from "../../shared/workTypes";
import type { AgentsRead } from "../agents/useAgentsRead";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { DecisionContextPanel } from "./DecisionContextPanel";
import { closeDecisionContext, openDecisionContext } from "./decisionContextStore";
import { installDialogShim } from "./dialogShim";
import { needsData, question, wait } from "./homeFixtures";
import { itemData } from "./projectFixtures";
import { NeedsSection } from "./NeedsSection";
import { WorkTaskPanel } from "./TaskPanel";
import { closeWorkItem } from "./taskPanelStore";

beforeAll(installDialogShim);

const TEXT: QuestionContextText = {
  ledHere: [{ at: "17 Dec 21:46", text: "The tech lead flagged that place pages show content posted by other people." }],
  rule: "Apple’s guideline 1.2 asks for a way to report content.",
  options: [{ label: "Add a “Report reel” button", cost: "About a day", effect: "Adds a report button before launch.", recommended: true }],
  ifItWaits: "Outside testers can’t be invited yet.",
};
const written = (over: Partial<NeedsContext> = {}): NeedsContext => ({ state: "written", text: TEXT, sources: [{ kind: "question", ref: "itm_13", at: null }], writtenAt: Date.now() - 5 * 60_000, stale: false, ...over });
const read = (data: NeedsYou): AgentsRead<NeedsYou> => ({ data, error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(() => Promise.resolve()) });
const KEY = "q:item:itm_13:41";
const CAPS = { getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: ["needs-context-1"] }) };

describe("the decision Context panel", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let hint: ((p: { key: string }) => void) | null;

  beforeEach(() => {
    resetStore();
    hint = null;
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    closeDecisionContext();
    closeWorkItem();
  });

  const mountCard = async (needs: NeedsYou, overrides: Record<string, unknown> = {}, absent: string[] = []) => {
    ({ api } = installMockApi(
      {
        ...CAPS,
        needsContext: () => Promise.resolve(written()),
        onNeedsContext: (cb: (p: { key: string }) => void) => {
          hint = cb;
          return () => {};
        },
        workItem: () => Promise.resolve(itemData({ header: { pill: "needs-you" } })),
        ...overrides,
      },
      { absent },
    ));
    h = mount(
      <>
        <NeedsSection needs={read(needs)} projectName={(s) => (s === "envie" ? "Envie" : null)} leadName="Manta" onOpenNeed={vi.fn()} />
        <DecisionContextPanel />
        <WorkTaskPanel onShowWhere={vi.fn() as never} />
      </>,
    );
    await h.flush();
    await h.flush();
  };
  const withKey = () => needsData({ itemWaits: [wait({ contextKey: KEY })] });
  const ctx = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-decision-context"]')!;
  const questionEl = () => h!.container.querySelector<HTMLElement>(".wm-ask-q")!;
  const openIt = async () => {
    await act(async () => void questionEl().querySelector<HTMLButtonElement>("button")!.click());
    await h!.flush();
    await h!.flush();
  };
  const headings = () => [...ctx().querySelectorAll("h2")].map((e) => e.textContent);

  describe("A4.1 the question opens its Context", () => {
    it("the question text is the button; pressing it reads needs:context with the box's key and opens the panel, headed 'Why #13 needs you' for a task's decision", async () => {
      await mountCard(withKey());
      expect(ctx().hasAttribute("open")).toBe(false);
      expect(questionEl().querySelector("button")!.textContent).toContain("Reels from other accounts");
      await openIt();
      expect(ctx().hasAttribute("open")).toBe(true);
      expect(api.calls.needsContext).toEqual([[{ key: KEY }]]);
      expect(ctx().querySelector("h1")!.textContent).toBe("Why #13 needs you");
      expect(ctx().querySelector(".wm-pill")!.textContent).toBe("Context");
    });

    it("opening it makes no other read or write: no artifact read, no task read, no answer, nothing marked", async () => {
      await mountCard(withKey());
      await openIt();
      for (const name of ["artifactsGet", "artifactsSeen", "workItem", "agentsItemWaitAnswer", "agentsItemWaitDismiss", "agentsQuestionAnswer", "agentsQuestionDismiss", "opencodePrompt"]) {
        expect(api.calls[name] ?? [], name).toHaveLength(0);
      }
    });

    it("a written text is drawn as the box worded it: what led here, the rule, the options, if it waits, and who wrote it", async () => {
      await mountCard(withKey());
      await openIt();
      expect(headings()).toEqual(["What led here", "What the rule says", "The options", "If it waits"]);
      expect(ctx().textContent).toContain("17 Dec 21:46: The tech lead flagged that place pages show content posted by other people.");
      expect(ctx().textContent).toContain("Add a “Report reel” button (recommended): About a day · Adds a report button before launch.");
      expect(ctx().textContent).toContain("Outside testers can’t be invited yet.");
      expect(ctx().textContent).toMatch(/Written by Manta today at .* from the question\./);
    });

    it("a stale text keeps its words and says the task has moved on", async () => {
      await mountCard(withKey(), { needsContext: () => Promise.resolve(written({ stale: true })) });
      await openIt();
      expect(ctx().textContent).toContain("Outside testers can’t be invited yet.");
      expect(ctx().textContent).toContain("The task has moved on since.");
    });

    it("a fallback shows 'The agent’s own words' with what the box kept, and no written sections", async () => {
      await mountCard(withKey(), { needsContext: () => Promise.resolve({ state: "fallback", text: { agentOwn: "I need a go or no-go on the report button." }, sources: [], writtenAt: null, stale: false }) });
      await openIt();
      expect(headings()).toEqual(["The agent’s own words"]);
      expect(ctx().textContent).toContain("I need a go or no-go on the report button.");
      expect(ctx().querySelector('[role="status"]')!.textContent).toBe("Manta couldn’t write this one up. This is what the agent said.");
    });

    it("pending: a calm line and the agent's own words at once; when the box says it is written the text replaces them", async () => {
      let state: NeedsContext = { state: "pending", text: null, sources: [], writtenAt: null, stale: false };
      await mountCard(needsData({ itemWaits: [wait({ contextKey: KEY, text: "Dev asked which way to go on the report button." })] }), { needsContext: () => Promise.resolve(state) });
      await openIt();
      expect(ctx().querySelector('[role="status"]')!.textContent).toMatch(/hasn’t written this one up yet/);
      expect(headings()).toEqual(["The agent’s own words"]);
      expect(ctx().textContent).toContain("Dev asked which way to go on the report button.");

      state = written();
      vi.useFakeTimers();
      try {
        await act(async () => hint?.({ key: KEY }));
        await act(async () => void (await vi.advanceTimersByTimeAsync(1500)));
      } finally {
        vi.useRealTimers();
      }
      await h!.flush();
      expect(api.calls.needsContext).toHaveLength(2);
      expect(headings()).toContain("What led here");
      expect(ctx().textContent).not.toContain("hasn’t written this one up yet");
    });

    it("it listens for its own key's needs.context and for nothing else: work.changed is not subscribed to, and when it fires nothing is read again", async () => {
      let work: ((p: { projects: string[]; version: number }) => void) | null = null;
      let workSubscriptions = 0;
      ({ api } = installMockApi({
        ...CAPS,
        needsContext: () => Promise.resolve(written()),
        onWorkChanged: (cb: typeof work) => {
          workSubscriptions += 1;
          work = cb;
          return () => {};
        },
      }));
      h = mount(<DecisionContextPanel />); // alone: the task panel and the card list subscribe to work.changed on their own
      await act(async () => openDecisionContext({ key: KEY, title: "Q", own: "q", project: "envie", item: null }));
      await h.flush();
      await h.flush();
      expect(api.calls.needsContext).toHaveLength(1);
      expect(workSubscriptions).toBe(0);
      expect(api.calls.onNeedsContext).toHaveLength(1);
      vi.useFakeTimers();
      try {
        await act(async () => work?.({ projects: [], version: 5 }));
        await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
      } finally {
        vi.useRealTimers();
      }
      expect(api.calls.needsContext).toHaveLength(1);
    });

    it("a hint for another decision's context does not read again", async () => {
      await mountCard(withKey());
      await openIt();
      vi.useFakeTimers();
      try {
        await act(async () => hint?.({ key: "q:item:itm_99:1" }));
        await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
      } finally {
        vi.useRealTimers();
      }
      expect(api.calls.needsContext).toHaveLength(1);
    });

    it("a read that fails is one calm line with Retry", async () => {
      let ok = false;
      await mountCard(withKey(), { needsContext: () => (ok ? Promise.resolve(written()) : Promise.reject(new Error("boom"))) });
      await openIt();
      expect(ctx().querySelector('[role="alert"]')!.textContent).toContain("Couldn’t load this decision’s context.");
      ok = true;
      await act(async () => void [...ctx().querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click());
      await h!.flush();
      expect(headings()).toContain("What led here");
    });

    it("Open #13 closes it and opens the task panel on that task", async () => {
      await mountCard(withKey());
      await openIt();
      const open = [...ctx().querySelectorAll("button")].find((b) => b.textContent === "Open #13")!;
      await act(async () => void open.click());
      await h!.flush();
      await h!.flush();
      expect(ctx().hasAttribute("open")).toBe(false);
      expect(api.calls.workItem?.[0]?.[0]).toMatchObject({ item: "itm_13", project: "envie" });
      expect(document.querySelector('dialog[data-testid="wm-task-panel"][open]')).not.toBeNull();
    });

    it("a task question (not a tracker hold) opens its context by the key the box named, headed by the question, and has no Open #n", async () => {
      await mountCard(needsData({ questions: [question({ contextKey: "q:task:sq_1" })] }));
      await openIt();
      expect(api.calls.needsContext).toEqual([[{ key: "q:task:sq_1" }]]);
      expect(ctx().querySelector("h1")!.textContent).toBe("Turn on the measurement?");
      expect([...ctx().querySelectorAll("button")].some((b) => /^Open /.test(b.textContent ?? ""))).toBe(false);
    });
  });

  describe("E1 no control without its action", () => {
    it("a decision the box named no context for: the question is plain text", async () => {
      await mountCard(needsData({ itemWaits: [wait()] }));
      expect(questionEl().querySelector("button")).toBeNull();
      expect(questionEl().textContent).toContain("Reels from other accounts");
    });
    it("a box without needs-context-1: plain text, and needs:context is never asked", async () => {
      await mountCard(withKey(), { getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: [] }) });
      expect(questionEl().querySelector("button")).toBeNull();
      expect(api.calls.needsContext ?? []).toHaveLength(0);
    });
    it("a transport with no needs:context call: plain text", async () => {
      await mountCard(withKey(), {}, ["needsContext"]);
      expect(questionEl().querySelector("button")).toBeNull();
    });
  });
});

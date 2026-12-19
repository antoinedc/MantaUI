// @vitest-environment jsdom
//
// Home (UI build plan A1.2, A1.7's states; row 2; round 9 §4): the greeting and one sentence, Needs you, Ready for you and a card per project with its 24-hour strip and chips. A section with nothing
// in it is not drawn and nothing announces that it is empty; loading is the delayed loader; a failed read is one calm line with Retry; no projects is today's new-project screen; a project card opens
// the project's conversation (and says why when it can't).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { NeedsYou } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { statusSentence } from "../../shared/workWords.mjs";

const openProject = vi.hoisted(() => vi.fn<(slug: string) => Promise<void>>());
vi.mock("../shell/openProject", async (importOriginal) => ({ ...(await importOriginal<typeof import("../shell/openProject")>()), openProject }));

import { Home } from "./Home";
import { LOADER_DELAY_MS } from "./DelayedLoader";
import { art, facts, homeData, needsData, question } from "./homeFixtures";

const needsRead = (data: NeedsYou | null): AgentsRead<NeedsYou> => ({ data, error: null, refreshError: null, updatedAt: 1, unsupported: false, loading: false, reload: vi.fn(() => Promise.resolve()) });

describe("Home", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let onOpenNeedsPage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetStore();
    useStore.setState({ drafts: [], activeDraftId: null });
    openProject.mockReset();
    openProject.mockResolvedValue(undefined);
    onOpenNeedsPage = vi.fn();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
  });

  const open = async (overrides: Record<string, unknown> = {}, needs: NeedsYou | null = needsData({ questions: [question()] })) => {
    ({ api } = installMockApi({ workHome: () => Promise.resolve(homeData()), artifactsReady: () => Promise.resolve({ rows: [art()], counts: { byProject: { envie: 1 }, total: 1 } }), agentsList: () => Promise.resolve([]), ...overrides }));
    h = mount(<Home needs={needsRead(needs)} onOpenNeedsPage={onOpenNeedsPage as () => void} />);
    await h.flush();
  };
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const card = (slug: string) => q(`[data-testid="wm-project-card"][data-slug="${slug}"]`)!;
  const press = (b: HTMLElement) => act(async () => void b.click());

  it("says good morning, afternoon or evening, then how the work is going and who needs you", async () => {
    await open();
    expect(q("h1")!.textContent).toMatch(/^Good (morning|afternoon|evening)$/);
    expect(q(".wm-lede")!.textContent).toBe(`${statusSentence(homeData().box.facts)} 2 decisions on Envie need you.`);
  });

  it("draws Needs you, Ready for you and the projects, in that order", async () => {
    await open();
    expect(qa("section h2").map((x) => x.textContent!.replace(/\s*New$/, ""))).toEqual(["Needs you", "Ready for you", "Projects"]);
    expect(qa('[data-testid="wm-decision"]')).toHaveLength(1);
    expect(qa('[data-testid="wm-artifact"]')).toHaveLength(1);
    expect(qa('[data-testid="wm-project-card"]').map((c) => c.getAttribute("data-slug"))).toEqual(["envie", "leasebot", "cantina"]);
  });

  describe("the narrow layout's ≡", () => {
    it("is in the top bar only when the shell asks for it, and opens the menu", async () => {
      await open();
      expect(q('.wm-top [aria-label="Menu"]')).toBeNull();
      h!.unmount();
      const onOpenMenu = vi.fn();
      ({ api } = installMockApi({ workHome: () => Promise.resolve(homeData()), artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }), agentsList: () => Promise.resolve([]) }));
      h = mount(<Home needs={needsRead(needsData())} onOpenNeedsPage={() => {}} onOpenMenu={onOpenMenu} />);
      await h.flush();
      await press(q('.wm-top [aria-label="Menu"]')!);
      expect(onOpenMenu).toHaveBeenCalledTimes(1);
    });
  });

  describe("a project card", () => {
    it("has its logo (named by its status, still), its sentence, chips only where there is something, the 24-hour strip and what runs", async () => {
      await open();
      const envie = card("envie");
      expect(envie.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Needs you");
      expect(card("leasebot").querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Running");
      expect(card("leasebot").querySelector('[role="img"]')!.hasAttribute("data-still")).toBe(true); // Home cards don't animate
      expect(card("cantina").querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Idle");
      expect(envie.querySelector(".wm-sent")!.textContent).toBe(statusSentence(facts({ running: 5, needs: 2, ready: 2 })));
      expect([...envie.querySelectorAll(".wm-chip")].map((c) => c.textContent)).toEqual(["2 need you", "2 ready"]);
      expect(card("leasebot").querySelector(".wm-chip")).toBeNull();
      expect(envie.querySelectorAll(".wm-strip i")).toHaveLength(24);
      expect(envie.querySelector(".wm-strip i:last-child")!.className).toBe("now");
      expect(envie.querySelector(".wm-axis")!.textContent).toBe("24 h5 running");
      expect(card("cantina").querySelector(".wm-axis")!.textContent).toBe("24 h"); // nothing running: no "0 running" line
      expect(card("cantina").querySelector(".wm-sent")!.textContent).toContain("Next up: #88");
    });

    it("opens the project's conversation", async () => {
      await open();
      await press(card("envie"));
      expect(openProject).toHaveBeenCalledWith("envie");
    });

    it("says why when the conversation can't be opened, and can be pressed again", async () => {
      openProject.mockRejectedValueOnce(new Error("its folder couldn't be found"));
      await open();
      await press(card("envie"));
      await h!.flush();
      expect(useStore.getState().appToasts.map((t) => [t.tone, t.message])).toEqual([["error", "Couldn’t open Envie: its folder couldn't be found."]]);
      expect((card("envie") as HTMLButtonElement).disabled).toBe(false);
      await press(card("envie"));
      expect(openProject).toHaveBeenCalledTimes(2);
    });

    it("a second press while one is opening opens nothing more", async () => {
      openProject.mockImplementation(() => new Promise(() => {}));
      await open();
      await press(card("envie"));
      await press(card("envie"));
      await press(card("leasebot"));
      expect(openProject).toHaveBeenCalledTimes(1);
    });
  });

  describe("A1.2 nothing is announced", () => {
    it("Needs you and Ready for you are absent when empty, with no 'nothing' line; the project cards remain", async () => {
      await open({ artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }) }, needsData());
      expect(qa("section h2").map((x) => x.textContent)).toEqual(["Projects"]);
      expect(h!.text()).not.toMatch(/Needs you|Ready for you|nothing needs|nothing ready|no decisions|all caught up|nothing yet/i);
      expect(qa('[data-testid="wm-project-card"]')).toHaveLength(3);
    });
    it("a quiet box has no lede", async () => {
      await open({ workHome: () => Promise.resolve(homeData({ box: { needs: 0, ready: 0, facts: facts() }, projects: [homeData().projects[2]] })) }, needsData());
      expect(q(".wm-lede")).toBeNull();
    });
    it("no projects at all is today's new-project screen: a new-project draft is made for the draft layer", async () => {
      expect(useStore.getState().drafts).toHaveLength(0);
      await open({ workHome: () => Promise.resolve(homeData({ projects: [], box: { needs: 0, ready: 0, facts: facts() } })), artifactsReady: () => Promise.resolve({ rows: [], counts: { byProject: {}, total: 0 } }) }, needsData());
      const drafts = useStore.getState().drafts;
      expect(drafts.map((d) => d.mode)).toEqual(["new-project"]);
      expect(useStore.getState().activeDraftId).toBe(drafts[0].id);
      expect(qa('[data-testid="wm-project-card"]')).toHaveLength(0);
      expect(q("section")).toBeNull();
    });
    it("with projects it makes no draft", async () => {
      await open();
      expect(useStore.getState().drafts).toHaveLength(0);
    });
  });

  describe("loading and errors (round 9 §4)", () => {
    it("the loader shows only after 300 ms and is gone the frame the read settles; the greeting is there throughout", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      let resolve: (v: unknown) => void = () => {};
      await open({ workHome: () => new Promise((r) => (resolve = r)) });
      expect(q("h1")).not.toBeNull();
      expect(q(".wm-loader")).toBeNull();
      await act(async () => void vi.advanceTimersByTime(LOADER_DELAY_MS + 50));
      expect(q(".wm-loader")).not.toBeNull();
      await act(async () => resolve(homeData()));
      expect(q(".wm-loader")).toBeNull();
      expect(qa('[data-testid="wm-project-card"]')).toHaveLength(3);
    });

    it("a read that fails is one calm line, with the greeting kept, and Retry asks again", async () => {
      let fail = true;
      await open({ workHome: () => (fail ? Promise.reject(new Error("Couldn't load your projects. Try again")) : Promise.resolve(homeData())) });
      expect(q('[role="alert"]')!.textContent).toBe("Couldn’t load your projects.Retry");
      expect(q("h1")).not.toBeNull();
      expect(qa('[data-testid="wm-project-card"]')).toHaveLength(0);
      fail = false;
      await press(qa("button").find((b) => b.textContent === "Retry")!);
      await h!.flush();
      expect(q(".wm-read-error")).toBeNull();
      expect(qa('[data-testid="wm-project-card"]')).toHaveLength(3);
    });

    it("a box that has no such read is the same one line, not a broken page", async () => {
      await open({ workHome: () => Promise.reject(new Error("unknown rpc channel work:home")) });
      expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load your projects.");
    });
  });

  describe("what Home asks the box", () => {
    it("two reads, once each: Home and what's ready; the Needs-you read is App's own", async () => {
      await open();
      expect(api.calls.workHome).toHaveLength(1);
      expect(api.calls.artifactsReady).toHaveLength(1);
      expect(api.calls.agentsNeedsYou ?? []).toHaveLength(0);
      expect(api.calls.topicsThread ?? []).toHaveLength(0);
    });
  });
});

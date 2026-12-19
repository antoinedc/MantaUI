// @vitest-environment jsdom
//
// The work-modes rail (UI build plan A1.1, A1.5, row 1): the badges are `work:counts` (blue needs, green ready, absent at 0), each project's logo is its status, and every row does something: the
// fall-through rows open today's pages, a project and Manta open their conversation, + starts a new project. No row is inert, and no row is drawn for a screen that doesn't exist yet.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { resetPackageAgentsForTest } from "../packageAgents";

const opens = vi.hoisted(() => ({ manta: vi.fn<(slug: string) => Promise<void>>() }));
vi.mock("./openProject", async (importOriginal) => ({ ...(await importOriginal<typeof import("./openProject")>()), openManta: opens.manta }));

import { WmRail, type RailPage } from "./WmSidebar";
import { countsData, homeData } from "../work/homeFixtures";

describe("WmRail", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const cb = { onHome: vi.fn(), onOpenProject: vi.fn(), onTeam: vi.fn(), onSchedules: vi.fn(), onSettings: vi.fn(), onNewProject: vi.fn() };

  beforeEach(() => {
    resetStore();
    resetPackageAgentsForTest();
    opens.manta.mockReset().mockResolvedValue(undefined);
    Object.values(cb).forEach((f) => f.mockReset());
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const open = async (page: RailPage = "home", overrides: Record<string, unknown> = {}, projectSlug: string | null = null, failedSchedules?: number) => {
    ({ api } = installMockApi({ workCounts: () => Promise.resolve(countsData()), workHome: () => Promise.resolve(homeData()), agentsList: () => Promise.resolve([{ slug: "manta", name: "Manta", role: "lead", description: "", isolation: "none", model: null, color: null, builtIn: true }]), ...overrides }));
    h = mount(<WmRail page={page} projectSlug={projectSlug} failedSchedules={failedSchedules} {...cb} />);
    await h.flush();
    await h.flush();
  };
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const row = (label: RegExp) => qa("nav button").find((b) => label.test(b.textContent ?? ""))!;
  const press = (b: HTMLElement) => act(async () => void b.click());
  const projectRow = (slug: string) => q(`[data-testid="wm-rail-project"][data-slug="${slug}"]`)!;

  describe("A1.1 the numbers are the box's", () => {
    it("Home carries what needs you, and each project its needs (blue) and what is ready (green); a badge is absent at 0", async () => {
      await open();
      expect(row(/^Home/).querySelector(".wm-cnt")!.textContent).toBe("2");
      expect(row(/^Home/).querySelector(".wm-cnt")!.getAttribute("aria-label")).toBe("2 need you");
      const envie = projectRow("envie");
      expect(envie.querySelector(".wm-cnt:not(.wm-cnt-ok)")!.textContent).toBe("2");
      expect(envie.querySelector(".wm-cnt-ok")!.textContent).toBe("2");
      expect(envie.querySelector(".wm-cnt-ok")!.getAttribute("aria-label")).toBe("2 ready");
      expect(projectRow("leasebot").querySelector(".wm-cnt")).toBeNull();
      expect(projectRow("cantina").querySelector(".wm-cnt")).toBeNull();
    });
    it("no Home badge when nothing needs you", async () => {
      await open("home", { workCounts: () => Promise.resolve(countsData({ box: { needs: 0, ready: 0 } })) });
      expect(row(/^Home/).querySelector(".wm-cnt")).toBeNull();
    });
    it("a count that changes follows the box (the counts, not Home's facts)", async () => {
      await open("home", { workCounts: () => Promise.resolve(countsData({ box: { needs: 5, ready: 0 }, projects: { envie: { status: "needs-you", needs: 5, ready: 0, running: 1 }, leasebot: { status: "quiet", needs: 0, ready: 3, running: 0 } } })) });
      expect(projectRow("envie").querySelector(".wm-cnt")!.textContent).toBe("5");
      expect(projectRow("envie").querySelector(".wm-cnt-ok")).toBeNull();
      expect(projectRow("leasebot").querySelector(".wm-cnt-ok")!.textContent).toBe("3");
      expect(projectRow("leasebot").querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Idle"); // the counts' status wins over Home's
    });
    it("the project's logo is its status: needs you, running, idle", async () => {
      await open();
      const logo = (slug: string) => projectRow(slug).querySelector('[role="img"]')!;
      expect(logo("envie").getAttribute("aria-label")).toBe("Needs you");
      expect(logo("leasebot").getAttribute("aria-label")).toBe("Running");
      expect(logo("leasebot").hasAttribute("data-still")).toBe(false); // the rail's logo breathes
      expect(logo("cantina").getAttribute("aria-label")).toBe("Idle");
    });
    it("reads the box twice and no more: the counts and the project list", async () => {
      await open();
      expect(api.calls.workCounts).toHaveLength(1);
      expect(api.calls.workHome).toHaveLength(1);
    });
  });

  describe("A1.5 every row does something", () => {
    it("Home, Team, Schedules, Settings and + call their opener, Manta opens its conversation and each project its page", async () => {
      await open();
      await press(row(/^Home/));
      await press(row(/^Team/));
      await press(row(/^Schedules/));
      await press(row(/^Settings/));
      await press(q('[aria-label="New project"]')!);
      await press(row(/^Manta/));
      for (const slug of ["envie", "leasebot", "cantina"]) {
        cb.onOpenProject.mockClear();
        await press(projectRow(slug));
        await h!.flush();
        expect(cb.onOpenProject).toHaveBeenCalledWith(slug);
      }
      expect([cb.onHome, cb.onTeam, cb.onSchedules, cb.onSettings, cb.onNewProject].map((f) => f.mock.calls.length)).toEqual([1, 1, 1, 1, 1]);
      expect(opens.manta).toHaveBeenCalledWith("manta");
    });

    it("no button of the rail is inert: pressing each one changes something the test can see", async () => {
      await open();
      const calls = () => Object.values(cb).reduce((n, f) => n + f.mock.calls.length, 0) + opens.manta.mock.calls.length;
      const buttons = qa("nav button");
      expect(buttons.length).toBe(1 + 1 + 1 + 3 + 3); // Home, Manta, +, three projects, Team, Schedules, Settings
      for (const b of buttons) {
        const before = calls();
        await press(b);
        await h!.flush();
        expect(calls(), b.textContent || b.getAttribute("aria-label") || "button").toBeGreaterThan(before);
      }
    });

    it("every row tells the narrow layout's drawer to close, whatever it opens", async () => {
      const onNavigate = vi.fn();
      ({ api } = installMockApi({ workCounts: () => Promise.resolve(countsData()), workHome: () => Promise.resolve(homeData()), agentsList: () => Promise.resolve([]) }));
      h = mount(<WmRail page="home" {...cb} onNavigate={onNavigate} />);
      await h.flush();
      await h.flush();
      for (const b of qa("nav button")) {
        const before = onNavigate.mock.calls.length;
        await press(b);
        await h.flush();
        expect(onNavigate.mock.calls.length, b.textContent || b.getAttribute("aria-label") || "button").toBeGreaterThan(before);
      }
    });

    it("a row for a screen that doesn't exist yet is not drawn: no Artifacts row, and no count on Schedules", async () => {
      await open();
      expect(row(/Artifacts/)).toBeUndefined();
      expect(row(/^Schedules/).querySelector(".wm-cnt")).toBeNull();
    });

    it("A8.2 Schedules carries one count, red: the failed runs nobody has picked up, absent at 0", async () => {
      await open("home", {}, null, 3);
      const badge = row(/^Schedules/).querySelector(".wm-cnt")!;
      expect(badge.textContent).toBe("3");
      expect(badge.classList.contains("wm-cnt-bad")).toBe(true);
      expect(badge.getAttribute("aria-label")).toBe("3 failed runs nobody has picked up");
      expect(row(/^Schedules/).querySelectorAll(".wm-cnt")).toHaveLength(1);
      h!.unmount();
      await open("home", {}, null, 1);
      expect(row(/^Schedules/).querySelector(".wm-cnt")!.getAttribute("aria-label")).toBe("1 failed run nobody has picked up");
      h!.unmount();
      await open("home", {}, null, 0);
      expect(row(/^Schedules/).querySelector(".wm-cnt")).toBeNull();
    });

    it("a project row opens that project's page, by its slug", async () => {
      await open();
      await press(projectRow("envie"));
      await press(projectRow("leasebot"));
      expect(cb.onOpenProject.mock.calls).toEqual([["envie"], ["leasebot"]]);
    });

    it("Manta's conversation that can't be opened says why in a toast, and the rail can be used again", async () => {
      opens.manta.mockRejectedValueOnce(new Error("its folder couldn't be found"));
      await open();
      await press(row(/^Manta/));
      await h!.flush();
      expect(useStore.getState().appToasts.map((t) => t.message)).toEqual(["Couldn’t open Manta: its folder couldn't be found."]);
      expect((projectRow("leasebot") as HTMLButtonElement).disabled).toBe(false);
    });
  });

  describe("what is selected", () => {
    it("marks the page that is open, and only that one", async () => {
      for (const [page, label] of [["home", /^Home/], ["team", /^Team/], ["schedules", /^Schedules/], ["settings", /^Settings/]] as const) {
        await open(page);
        expect(qa("nav [aria-current]").map((b) => b.textContent)).toEqual([row(label).textContent]);
        h!.unmount();
        h = null;
      }
    });
    it("a project's page marks that project's row, and no other", async () => {
      await open("project", {}, "leasebot");
      expect(qa("nav [aria-current]").map((b) => b.getAttribute("data-slug"))).toEqual(["leasebot"]);
    });
    it("with a conversation on screen (no page) it marks Manta's when Manta's window is the one open, else nothing", async () => {
      useStore.setState({ activeProjectName: "manta-agents", activeWindowByProject: { "manta-agents": 0 } });
      await open(null);
      expect(qa("nav [aria-current]").map((b) => b.textContent)).toEqual([row(/^Manta/).textContent]);
      h!.unmount();
      h = null;
      useStore.setState({ activeProjectName: "envie", activeWindowByProject: { envie: 3 } });
      await open(null);
      expect(qa("nav [aria-current]")).toHaveLength(0);
    });
  });

  it("the Settings row carries the update dot when an update is ready", async () => {
    useStore.setState({ updatePrompt: { version: "9.9.9" } as never });
    await open("home");
    expect(row(/^Settings/).querySelector('[aria-label="Update available"]')).not.toBeNull();
    h!.unmount();
    h = null;
    useStore.setState({ updatePrompt: null });
    await open("home");
    expect(row(/^Settings/).querySelector('[aria-label="Update available"]')).toBeNull();
  });
  describe("P11: Rename and Close project on a project's context menu", () => {
    const rightClick = (el: HTMLElement) => act(() => void el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 90 })));
    const menuItems = () => qa('[data-testid="wm-context-menu"] [role="menuitem"]');
    const choose = async (label: string) => {
      await press(menuItems().find((b) => b.textContent === label)!);
      await h!.flush();
      await h!.flush();
    };
    const CAPS = (...ids: string[]) => ({ getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: ids }) });
    const dialogButton = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => b.textContent === label);
    const preview = { title: "Close Envie?", body: "Its chats and terminals end.", confirmLabel: "Close project", runningCount: 0, worktrees: [] };

    it("right-click names the project's actions: Rename and Close project, and nothing else on the other rows", async () => {
      await open();
      rightClick(projectRow("envie"));
      expect(q('[data-testid="wm-context-menu"]')!.getAttribute("aria-label")).toBe("Envie actions");
      expect(menuItems().map((b) => b.textContent)).toEqual(["Rename", "Close project"]);
      await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      rightClick(row(/^Team/));
      expect(q('[data-testid="wm-context-menu"]')).toBeNull();
    });

    it("Shift+F10 on the focused project row opens the same menu", async () => {
      await open();
      const envie = projectRow("envie");
      envie.focus();
      act(() => void envie.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true })));
      expect(menuItems().map((b) => b.textContent)).toEqual(["Rename", "Close project"]);
    });

    it("Rename: the project's workspace is asked of the box, then renamed with the name typed (tmux:rename-session), and the open project follows the name the box gave", async () => {
      await open("home", { agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie-ws", windowIndex: 0 }), tmuxRenameSession: () => Promise.resolve({ name: "envie-app" }) });
      act(() => void useStore.setState({ refresh: (() => Promise.resolve()) as never, projects: [{ tmuxSession: "envie-ws", defaultCwd: "/x", attached: true, windows: [] }] as never, activeProjectName: "envie-ws" }));
      rightClick(projectRow("envie"));
      await choose("Rename");
      expect(api.calls.agentsOpenProjectChat).toEqual([[{ project: "envie" }]]);
      const input = document.querySelector<HTMLInputElement>('input[aria-label="New name"]')!;
      expect(input.value).toBe("envie-ws");
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "envie app");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => void document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(api.calls.tmuxRenameSession).toEqual([[{ oldName: "envie-ws", newName: "envie app", returnName: true }]]);
      expect(useStore.getState().activeProjectName).toBe("envie-app");
    });

    it("Close project: the box words the confirm for that workspace; nothing closes until it is confirmed, then the whole project is closed", async () => {
      await open("home", { ...CAPS("sessions-close-1"), agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie-ws", windowIndex: 0 }), sessionsClosePreview: () => Promise.resolve(preview), sessionsClose: () => Promise.resolve({ ok: true, removed: [], kept: [], failed: [], warnings: [], notice: null }) });
      act(() => void useStore.setState({ refresh: (() => Promise.resolve()) as never }));
      rightClick(projectRow("envie"));
      await choose("Close project");
      expect(api.calls.sessionsClosePreview).toEqual([[{ project: "envie-ws" }]]);
      expect(api.calls.sessionsClose ?? []).toHaveLength(0);
      expect(document.body.textContent).toContain("Close Envie?");
      await press(dialogButton("Close project")!);
      await h!.flush();
      expect(api.calls.sessionsClose).toEqual([[{ project: "envie-ws" }]]);
    });

    it("a project whose conversation lives in Manta's own space has no workspace to close: a sentence says so and no dialog opens", async () => {
      await open("home", { ...CAPS("sessions-close-1"), agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 3 }), sessionsClosePreview: () => Promise.resolve(preview) });
      rightClick(projectRow("envie"));
      await choose("Close project");
      expect(api.calls.sessionsClosePreview ?? []).toHaveLength(0);
      expect(document.body.textContent).not.toContain("Close Envie?");
      expect(useStore.getState().appToasts.at(-1)?.message).toMatch(/Manta’s own space/);
    });

    it("when the box can't name the workspace, a toast says why and nothing opens", async () => {
      await open("home", { agentsOpenProjectChat: () => Promise.reject(new Error("its folder couldn’t be found")) });
      rightClick(projectRow("envie"));
      await choose("Rename");
      expect(useStore.getState().appToasts.at(-1)?.message).toBe("Couldn’t find Envie’s workspace: its folder couldn’t be found.");
      expect(document.querySelector('input[aria-label="New name"]')).toBeNull();
    });

    it("a box without the close flow says to update instead of asking", async () => {
      await open("home", { ...CAPS(), agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie-ws", windowIndex: 0 }), sessionsClosePreview: () => Promise.resolve(preview) });
      rightClick(projectRow("envie"));
      await choose("Close project");
      expect(api.calls.sessionsClosePreview ?? []).toHaveLength(0);
      expect(useStore.getState().appToasts.at(-1)?.message).toBe("Update your box to use this");
    });
  });

});

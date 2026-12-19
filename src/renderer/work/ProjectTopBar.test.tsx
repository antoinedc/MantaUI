// @vitest-environment jsdom
//
// The project's top bar (UI build plan row 3; guide `tabs`): "Projects / Envie" and a labelled navigation of five buttons: the one being shown is `aria-current="page"` (not a tablist: they
// are screens, and the guide says the tab pattern is not for page navigation). Only the views that exist are drawn: Artifacts only where the box can list artifacts (P3).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, type Harness } from "../testHarness";
import { ProjectTopBar, type ProjectTab } from "./ProjectTopBar";

describe("ProjectTopBar", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    installMockApi();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const views = () => [...h!.container.querySelectorAll<HTMLButtonElement>('nav[aria-label="Project view"] button')];
  const el = (tab: ProjectTab = "overview", onTab: (t: ProjectTab) => void = () => {}, busy: ProjectTab | null = null) => <ProjectTopBar name="Envie" tab={tab} busy={busy} onTab={onTab} />;

  it("names the project and draws the five views that exist, the one being shown marked as the current page", () => {
    h = mount(el("conversation"));
    expect(h.container.querySelector("b")!.textContent).toBe("Envie");
    expect(views().map((t) => [t.textContent, t.getAttribute("aria-current")])).toEqual([["Overview", null], ["Conversation", "page"], ["Artifacts", null], ["Sessions", null], ["File explorer", null]]);
  });

  it("it is a navigation, not a tablist: no tab roles, so nothing promises tab panels around the chat and the Explorer", () => {
    h = mount(el());
    expect(h.container.querySelector('[role="tablist"], [role="tab"], [aria-selected]')).toBeNull();
    expect(h.container.querySelector("nav")).not.toBeNull();
  });

  it("every view is in the tab order and a press chooses it", () => {
    const onTab = vi.fn();
    h = mount(el("overview", onTab));
    expect(views().map((t) => t.tabIndex)).toEqual([0, 0, 0, 0, 0]);
    act(() => views()[4].click());
    expect(onTab).toHaveBeenCalledWith("files");
  });

  it("while one view is opening the others can't be pressed, and it says it is busy", () => {
    h = mount(el("overview", () => {}, "conversation"));
    expect(views().map((t) => [t.disabled, t.getAttribute("aria-busy")])).toEqual([[true, null], [false, "true"], [true, null], [true, null], [true, null]]);
  });

  it("the narrow layout's ≡ is drawn only when the shell asks for it", () => {
    const open = vi.fn();
    h = mount(<ProjectTopBar name="Envie" tab="overview" onTab={() => {}} onOpenMenu={open} />);
    act(() => h!.container.querySelector<HTMLElement>('[aria-label="Menu"]')!.click());
    expect(open).toHaveBeenCalled();
    h.unmount();
    h = mount(el());
    expect(h.container.querySelector('[aria-label="Menu"]')).toBeNull();
  });

  it("Artifacts is drawn only where the box can list artifacts: an older transport has no tab to nothing", () => {
    installMockApi({}, { absent: ["artifactsAll"] });
    h = mount(el());
    expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Sessions", "File explorer"]);
  });

  it("Sessions is drawn only where the box can list its sessions and name the project's conversation", () => {
    installMockApi({}, { absent: ["agentsTasks"] });
    h = mount(el());
    expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Artifacts", "File explorer"]);
    h.unmount();
    installMockApi({}, { absent: ["agentsOpenProjectChat"] });
    h = mount(el());
    expect(views().map((t) => t.textContent)).toEqual(["Overview", "Conversation", "Artifacts", "File explorer"]);
  });

  it("pressing Sessions chooses it", () => {
    const onTab = vi.fn();
    h = mount(el("overview", onTab));
    act(() => views()[3].click());
    expect(onTab).toHaveBeenCalledWith("sessions");
  });

  it("pressing Artifacts chooses it", () => {
    const onTab = vi.fn();
    h = mount(el("overview", onTab));
    act(() => views()[2].click());
    expect(onTab).toHaveBeenCalledWith("artifacts");
  });
});

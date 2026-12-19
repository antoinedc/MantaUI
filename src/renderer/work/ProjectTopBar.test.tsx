// @vitest-environment jsdom
//
// The project's top bar (UI build plan row 3; guide `tabs`): "Projects / Envie" and a native tablist: `aria-selected` on the chosen tab, focus entering at the chosen tab, arrows moving focus without
// choosing (choosing a tab opens a window), Enter or Space choosing. Only the tabs that exist are drawn.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "../testHarness";
import { ProjectTopBar, type ProjectTab } from "./ProjectTopBar";

describe("ProjectTopBar", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const tabs = () => [...h!.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const el = (tab: ProjectTab = "overview", onTab: (t: ProjectTab) => void = () => {}, busy: ProjectTab | null = null) => <ProjectTopBar name="Envie" tab={tab} busy={busy} onTab={onTab} />;
  const key = (target: HTMLElement, k: string) => act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));

  it("names the project and draws the three tabs that exist, the chosen one selected and the only one in the tab order", () => {
    h = mount(el("conversation"));
    expect(h.container.querySelector("b")!.textContent).toBe("Envie");
    expect(h.container.querySelector('[role="tablist"]')!.getAttribute("aria-label")).toBe("Project view");
    expect(tabs().map((t) => [t.textContent, t.getAttribute("aria-selected"), t.tabIndex])).toEqual([["Overview", "false", -1], ["Conversation", "true", 0], ["File explorer", "false", -1]]);
  });

  it("a press chooses the tab", () => {
    const onTab = vi.fn();
    h = mount(el("overview", onTab));
    act(() => tabs()[2].click());
    expect(onTab).toHaveBeenCalledWith("files");
  });

  it("arrows, Home and End move focus and choose nothing", () => {
    const onTab = vi.fn();
    h = mount(el("overview", onTab));
    tabs()[0].focus();
    key(tabs()[0], "ArrowRight");
    expect(document.activeElement).toBe(tabs()[1]);
    key(tabs()[1], "ArrowRight");
    key(tabs()[2], "ArrowRight"); // wraps
    expect(document.activeElement).toBe(tabs()[0]);
    key(tabs()[0], "ArrowLeft");
    expect(document.activeElement).toBe(tabs()[2]);
    key(tabs()[2], "Home");
    expect(document.activeElement).toBe(tabs()[0]);
    key(tabs()[0], "End");
    expect(document.activeElement).toBe(tabs()[2]);
    expect(onTab).not.toHaveBeenCalled();
    expect(tabs().map((t) => t.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
  });

  it("while one tab is opening the others can't be pressed, and it says it is busy", () => {
    h = mount(el("overview", () => {}, "conversation"));
    expect(tabs().map((t) => [t.disabled, t.getAttribute("aria-busy")])).toEqual([[true, null], [false, "true"], [true, null]]);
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
});

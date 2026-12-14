// @vitest-environment jsdom
//
// The Routines list filters (search, project chips, Hide disabled) against the demo fixture:
// ronda ×2 (Daily analytics digest, Error budget check), better-ui ×4 (Weekly bug triage, Crash report sweep,
// Docs drift check, Release notes draft — paused), ethernal ×1 (Dependency audit), marketing ×1 (Competitor pricing scan).

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "./testHarness";
import { createRoutinesStore, ROUTINES_T0 } from "./api/demoRoutines";
import { RoutinesPane } from "./RoutinesPane";
import { ROUTINES_HIDE_DISABLED_KEY, filterRoutines } from "./routinesView";
import { pinDemoClock } from "./clock";
import type { RoutinesSummary } from "../shared/routines";

describe("Routines list filters", () => {
  let h: Harness | null = null;
  let summary: RoutinesSummary;
  const store = createRoutinesStore();
  beforeEach(async () => {
    resetStore();
    localStorage.clear();
    pinDemoClock(ROUTINES_T0);
    summary = await store.summary();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function mountPane() {
    installMockApi({});
    h = mount(
      <RoutinesPane
        summary={summary}
        error={null}
        reload={vi.fn(() => Promise.resolve())}
        onOpenRoutine={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenTranscript={vi.fn()}
        onNewRoutine={vi.fn()}
      />,
    );
    await h.flush();
  }
  const rows = () =>
    [...h!.container.querySelectorAll(".manta-routines-table [role=button]")].map(
      (r) => r.querySelector(".font-semibold")?.textContent ?? "",
    );
  const chips = () =>
    [...h!.container.querySelectorAll('[aria-label="Filter by project"] button')].map((b) => b.textContent ?? "");
  const chip = (label: string) =>
    [...h!.container.querySelectorAll('[aria-label="Filter by project"] button')].find((b) => b.textContent === label) as HTMLElement | undefined;
  const search = () => h!.container.querySelector('input[type="search"]') as HTMLInputElement;
  const hideSwitch = () => h!.container.querySelector('[role="switch"][aria-label="Hide disabled routines"]') as HTMLElement;
  async function type(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), value);
      search().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function click(el: Element | null | undefined) {
    expect(el).toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
  }

  it("hides disabled routines by default: the switch is on, the paused routine is neither listed nor counted", async () => {
    await mountPane();
    expect(hideSwitch().getAttribute("aria-checked")).toBe("true");
    expect(rows()).not.toContain("Release notes draft");
    expect(rows()).toHaveLength(7);
    expect(chips()).toEqual(["better-ui (3)", "ethernal (1)", "marketing (1)", "ronda (2)"]);
  });

  it("turning the switch off shows the disabled routine and counts it, and the choice is remembered", async () => {
    await mountPane();
    await click(hideSwitch());
    expect(hideSwitch().getAttribute("aria-checked")).toBe("false");
    expect(rows()).toContain("Release notes draft");
    expect(rows()).toHaveLength(8);
    expect(chips()).toContain("better-ui (4)");
    expect(localStorage.getItem(ROUTINES_HIDE_DISABLED_KEY)).toBe("0");

    h!.unmount();
    await mountPane();
    expect(hideSwitch().getAttribute("aria-checked")).toBe("false");
    expect(rows()).toHaveLength(8);
  });

  it("searches by routine name, case-insensitively, as a substring", async () => {
    await mountPane();
    await type("DIGEST");
    expect(rows()).toEqual(["Daily analytics digest"]);
  });

  it("searches by project name", async () => {
    await mountPane();
    await type("ethern");
    expect(rows()).toEqual(["Dependency audit"]);
  });

  it("chips and their counts follow the search and the switch", async () => {
    await mountPane();
    await type("check");
    // Docs drift check (better-ui), Error budget check (ronda); the paused Release notes draft doesn't match anyway.
    expect(chips()).toEqual(["better-ui (1)", "ronda (1)"]);
    await type("");
    await click(hideSwitch());
    await type("release");
    expect(chips()).toEqual(["better-ui (1)"]);
    await click(hideSwitch());
    expect(chips()).toEqual([]);
  });

  it("clicking a chip filters the list to that project; clicking it again clears the filter", async () => {
    await mountPane();
    await click(chip("ronda (2)"));
    expect(rows().sort()).toEqual(["Daily analytics digest", "Error budget check"]);
    expect(chip("ronda (2)")!.getAttribute("aria-pressed")).toBe("true");
    expect(chip("better-ui (3)")!.getAttribute("aria-pressed")).toBe("false");
    // The other chips stay: only one project filter at a time, the next click switches it.
    await click(chip("ethernal (1)"));
    expect(rows()).toEqual(["Dependency audit"]);
    await click(chip("ethernal (1)"));
    expect(rows()).toHaveLength(7);
    expect(chip("ethernal (1)")!.getAttribute("aria-pressed")).toBe("false");
  });

  it("says so in one line when nothing matches, and the list comes back when the search is cleared", async () => {
    await mountPane();
    await type("zzz");
    expect(rows()).toEqual([]);
    expect(h!.container.querySelector(".manta-routines-nomatch")?.textContent).toBe("No routines match these filters.");
    await type("");
    expect(h!.container.querySelector(".manta-routines-nomatch")).toBeNull();
    expect(rows()).toHaveLength(7);
  });
});

describe("filterRoutines", () => {
  const r = (name: string, projectName: string | null, enabled = true) =>
    ({ name, projectName, directory: projectName ? `/x/${projectName}` : "", enabled, destination: { type: "new-session" } }) as never;

  it("drops a chosen project once the search or the switch leaves it no routines, instead of showing an empty list", () => {
    const list = [r("a", "p1"), r("b", "p2", false)];
    const out = filterRoutines(list, { query: "", hideDisabled: true, project: "p2" });
    expect(out.project).toBeNull();
    expect(out.visible.map((x) => x.name)).toEqual(["a"]);
  });

  it("puts routines with no project under one 'No project' chip, last", () => {
    const out = filterRoutines([r("a", null), r("b", "zed"), r("c", null)], { query: "", hideDisabled: true, project: null });
    expect(out.chips).toEqual([
      { project: "zed", count: 1 },
      { project: "No project", count: 2 },
    ]);
    expect(filterRoutines([r("a", null), r("b", "zed")], { query: "", hideDisabled: true, project: "No project" }).visible.map((x) => x.name)).toEqual(["a"]);
  });

  it("never treats a routine that runs inside a chat as disabled", () => {
    const inChat = { ...(r("c", "p1", false) as object), destination: { type: "session" } } as never;
    expect(filterRoutines([inChat], { query: "", hideDisabled: true, project: null }).visible).toHaveLength(1);
  });
});

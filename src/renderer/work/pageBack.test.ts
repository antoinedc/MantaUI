// Where the back link of a run's report page leads: the page the person was on, named by what it is.

import { describe, expect, it } from "vitest";
import type { WmView } from "../shell/wmView";
import { pageBack } from "./pageBack";

describe("pageBack", () => {
  it("Home is 'Home', a project's page is the project's name (whatever tab it was on), the global Artifacts screen 'Artifacts'", () => {
    expect(pageBack({ page: "home" }, "")).toEqual({ label: "Home", view: { page: "home" } });
    const artifacts: WmView = { page: "project", slug: "ronda", tab: "artifacts" };
    expect(pageBack(artifacts, "Ronda")).toEqual({ label: "Ronda", view: artifacts });
    expect(pageBack({ page: "artifacts" }, "")?.label).toBe("Artifacts");
    expect(pageBack({ page: "schedules" }, "")?.label).toBe("Schedules");
  });

  it("a project whose name isn't known yet is its slug", () => {
    expect(pageBack({ page: "project", slug: "ronda", tab: "overview" }, "")?.label).toBe("ronda");
  });

  it("a conversation on screen is the view null, and back goes to it", () => {
    expect(pageBack(null, "")).toEqual({ label: "Conversation", view: null });
  });

  it("another run's report leads back to wherever IT came from, so back never lands on the page the person has just left", () => {
    const back = { label: "Home", view: { page: "home" } as WmView };
    expect(pageBack({ page: "schedule", id: "r", run: "x", back }, "")).toBe(back);
    expect(pageBack({ page: "schedule", id: "r", run: "x" }, "")).toBeUndefined();
  });

  it("a schedule's own page (no run selected) is a page to come back to: its own link, named by the schedule", () => {
    const view: WmView = { page: "schedule", id: "rondapuls" };
    expect(pageBack(view, "", "Daily ronda pulse")).toEqual({ label: "Daily ronda pulse", view });
    expect(pageBack(view, "")?.label).toBe("Schedule"); // (the name isn't known yet)
    // arrived at with a way back of its own, it is still the page the person is on
    const withBack: WmView = { page: "schedule", id: "rondapuls", back: { label: "Home", view: { page: "home" } } };
    expect(pageBack(withBack, "", "Daily ronda pulse")).toEqual({ label: "Daily ronda pulse", view: withBack });
  });
});

// @vitest-environment jsdom
//
// The three limits on Settings → Servers: saved on leaving the field or Enter, with the outcome shown.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { Sandbox, ServersList } from "../../shared/servers";
import { mount, installMockApi, type Harness } from "../testHarness";
import { ServersCard } from "./ServersCard";

const sandbox = (over: Partial<Sandbox> = {}): Sandbox => ({
  id: "freestyle", name: "Freestyle", secret: "MANTA_FREESTYLE_KEY", state: "ready", running: 2, maxRunning: 5, todayUsd: 1, dailyUsd: 5, limits: "editable",
  each: { cores: 2, memoryGb: 4, hourUsd: 0.13 }, usage: null, unsaved: { count: 0, first: [] }, ...over,
});
const listOf = (s: Sandbox): ServersList => ({ canAdd: true, servers: [], adding: [], box: { name: "my-box", running: 0, places: 4, cpuPct: null, memUsedPct: null, diskFreeGb: null }, sandboxes: [s] });

let h: Harness | null = null;
afterEach(() => {
  h?.unmount();
  h = null;
  document.body.replaceChildren();
});

/** A box that keeps what is saved; `answer` replaces its answer. */
async function open(over: Partial<Sandbox> = {}, answer?: () => Promise<unknown>, boxLimits?: "editable" | "unreadable") {
  const world = { entry: sandbox(over), places: 10 };
  const list = () => {
    const l = listOf(world.entry);
    return { ...l, box: { ...l.box, places: world.places, limits: boxLimits } };
  };
  const set = vi.fn(async (key: string, value: number) => {
    if (answer) return answer();
    if (key === "maxRunningJobs") world.places = value;
    else world.entry = { ...world.entry, ...(key === "dailyUsd" ? { dailyUsd: value } : { maxRunning: value }) };
    return { ok: true };
  });
  installMockApi({ serversList: () => Promise.resolve(list()), onServersChanged: () => () => {}, serversSetLimit: set });
  h = mount(<ServersCard />);
  await h.flush();
  return set;
}
const input = (id: string) => h!.container.querySelector<HTMLInputElement>(`#limit-freestyle-${id}`)!;
const status = (id: string) => h!.container.querySelector(`#limit-freestyle-${id}-status`)!.textContent;
async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function leave(el: HTMLInputElement) {
  await act(async () => void el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  await h!.flush();
}

describe("Freestyle's limits", () => {
  it("shows the box's values and saves each when left, saying Saved and showing the new figure", async () => {
    const set = await open();
    expect([input("usd").value, input("machines").value]).toEqual(["5", "5"]);
    await type(input("usd"), "20");
    await leave(input("usd"));
    await type(input("machines"), "12");
    await leave(input("machines"));
    expect(set.mock.calls).toEqual([["dailyUsd", 20], ["maxMachines", 12]]);
    expect([input("usd").value, status("usd"), input("machines").value, status("machines")]).toEqual(["20", "Saved", "12", "Saved"]);
    expect(h!.container.textContent).toContain("2 of 12 tasks running");
  });

  it("Enter saves; leaving an unchanged field saves nothing", async () => {
    const set = await open();
    await leave(input("usd"));
    await type(input("usd"), "6");
    await type(input("usd"), "5");
    await leave(input("usd"));
    expect(set).not.toHaveBeenCalled();
    await type(input("usd"), "7");
    await act(async () => void input("usd").form!.requestSubmit());
    await h!.flush();
    expect(set.mock.calls).toEqual([["dailyUsd", 7]]);
  });

  it("says what may be entered, and asks the box nothing, for a value out of bounds", async () => {
    const set = await open();
    for (const [value, said] of [["0", "a whole number from 1 to 100"], ["101", "a whole number from 1 to 100"], ["2.5", "a whole number from 1 to 100"], ["", "a whole number from 1 to 100"]]) {
      await type(input("machines"), value);
      await leave(input("machines"));
      expect(status("machines")).toBe(`Enter ${said}.`);
      expect(input("machines").getAttribute("aria-invalid")).toBe("true");
    }
    expect(set).not.toHaveBeenCalled();
  });

  it("a save the box refuses shows its reason and keeps what was typed", async () => {
    await open({}, async () => ({ ok: false, code: "failed", message: "Your box didn’t save this: its disk is full." }));
    await type(input("usd"), "20");
    await leave(input("usd"));
    expect([input("usd").value, status("usd")]).toEqual(["20", "Your box didn’t save this: its disk is full."]);
  });

  it("says a saved limit that isn’t in use yet", async () => {
    await open({}, async () => ({ ok: true, notInUse: true }));
    await type(input("usd"), "20");
    await leave(input("usd"));
    expect(status("usd")).toBe("Saved, but not in use yet. Your box applies it when it can.");
  });

  it("a box that doesn't answer is said, never Saved", async () => {
    await open({}, async () => Promise.reject(new Error("Failed to fetch")));
    await type(input("usd"), "20");
    await leave(input("usd"));
    expect(status("usd")).toBe("The box didn’t answer, so this may not be saved. Try again.");
  });

  it("an unreadable settings file says so instead of offering the fields", async () => {
    await open({ limits: "unreadable" });
    expect(h!.container.querySelector("input")).toBeNull();
    expect(h!.container.textContent).toContain("settings file can’t be read");
  });

  it("an older box, or a box with nothing to set, has no fields", async () => {
    await open({ limits: undefined });
    expect(h!.container.querySelector("input")).toBeNull();
  });
});

describe("the box's task limit", () => {
  const field = () => h!.container.querySelector<HTMLInputElement>("#limit-box-tasks");

  it("is set on the box's row and shows at once in its reading", async () => {
    const set = await open({}, undefined, "editable");
    await type(field()!, "4");
    await leave(field()!);
    expect(set.mock.calls).toEqual([["maxRunningJobs", 4]]);
    expect(h!.container.querySelector("[data-box-row]")!.textContent).toContain("0 of 4 tasks running");
    expect(h!.container.querySelector("#limit-box-tasks-status")!.textContent).toBe("Saved");
  });

  it("takes no value under 3", async () => {
    const set = await open({}, undefined, "editable");
    await type(field()!, "2");
    await leave(field()!);
    expect(set).not.toHaveBeenCalled();
    expect(h!.container.querySelector("#limit-box-tasks-status")!.textContent).toBe("Enter a whole number from 3 to 100.");
  });

  it("an unreadable settings file says so; an older box has no field", async () => {
    await open({}, undefined, "unreadable");
    expect(field()).toBeNull();
    expect(h!.container.querySelector("[data-box-row]")!.textContent).toContain("settings file can’t be read");
    h!.unmount();
    document.body.replaceChildren();
    await open();
    expect(field()).toBeNull();
    expect(h!.container.querySelector("[data-box-row]")!.textContent).not.toContain("settings file");
  });
});

describe("a correction made while the first save is still on its way", () => {
  /** A box whose answers are given by hand, in order. */
  async function slow() {
    const answers: ((res: unknown) => void)[] = [];
    const set = await open({}, () => new Promise((resolve) => answers.push(resolve)));
    const answer = async (res: unknown) => {
      await act(async () => answers.shift()!(res));
      await h!.flush();
    };
    return { set, answer };
  }
  const commit = async (value: string) => {
    await type(input("usd"), value);
    await leave(input("usd"));
  };

  it("is saved too, also back to the old value, and only it is called Saved", async () => {
    const { set, answer } = await slow();
    await commit("80");
    await commit("5");
    await answer({ ok: true });
    expect(status("usd")).toBe("Saving…");
    expect(set.mock.calls).toEqual([["dailyUsd", 80], ["dailyUsd", 5]]);
    await answer({ ok: true });
    expect(status("usd")).toBe("Saved");
  });

  it("is sent once, and not at all when the value ends where the save on its way puts it", async () => {
    const { set, answer } = await slow();
    await commit("80");
    await commit("60");
    await commit("80");
    await leave(input("usd"));
    await answer({ ok: true });
    expect(set.mock.calls).toEqual([["dailyUsd", 80]]);
    expect(status("usd")).toBe("Saved");
  });

  it("is still sent when the first save fails", async () => {
    const { set, answer } = await slow();
    await commit("80");
    await commit("5");
    await answer({ ok: false, code: "failed", message: "no" });
    expect(set.mock.calls).toEqual([["dailyUsd", 80], ["dailyUsd", 5]]);
  });
});

describe("a box from before the limits could be set", () => {
  const notes = () => [...h!.container.querySelectorAll('[role="note"]')].map((e) => e.textContent);
  async function openOld(sandboxes: boolean) {
    const { sandboxes: entry, ...rest } = listOf(sandbox({ limits: undefined }));
    installMockApi({ serversList: () => Promise.resolve(sandboxes ? { ...rest, sandboxes: entry } : rest), onServersChanged: () => () => {} });
    h = mount(<ServersCard />);
    await h.flush();
  }

  it("is told to update, once", async () => {
    await openOld(true);
    expect(notes()).toEqual(["Update your box to change limits here"]);
  });

  it("also with no sandboxes in its list: still one note", async () => {
    await openOld(false);
    expect(notes()).toEqual(["Update your box to see sandboxes here"]);
  });

  it("a current box with Freestyle not set up has no note", async () => {
    await open({ limits: undefined }, undefined, "editable");
    expect(notes()).toEqual([]);
  });
});

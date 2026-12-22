// @vitest-environment jsdom
//
// What the person can do about a failed task (Resume, Run again, Reconnect, Drop): which buttons the box's `actions` and the reason give, what each press calls, that Drop asks first in a native modal
// <dialog> with Cancel focused, and that every outcome is said (a refusal is the box's sentence under the buttons, a success a toast). jsdom has no showModal: `installDialogShim`.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { useStore } from "../store";
import { installDialogShim } from "./dialogShim";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { FailureActions, seatProviderOf } from "./FailureActions";

beforeAll(installDialogShim);

describe("FailureActions", () => {
  let h: Harness | null = null;
  const workRunAgain = vi.fn();
  const workResume = vi.fn();
  const workDrop = vi.fn();
  let settingsAsked: Array<{ section?: string; provider?: string }> = [];
  const onSettings = (e: Event) => settingsAsked.push((e as CustomEvent).detail);

  beforeEach(() => {
    resetStore();
    useStore.setState({ appToasts: [] });
    workRunAgain.mockReset().mockResolvedValue({ ok: true });
    workResume.mockReset().mockResolvedValue({ ok: true });
    workDrop.mockReset().mockResolvedValue({ ok: true });
    settingsAsked = [];
    window.addEventListener("manta-open-settings", onSettings);
  });
  afterEach(() => {
    window.removeEventListener("manta-open-settings", onSettings);
    h?.unmount();
    h = null;
  });

  const open = async (props: Partial<Parameters<typeof FailureActions>[0]> = {}) => {
    installMockApi({ workRunAgain, workResume, workDrop });
    h = mount(<FailureActions project="envie" item="itm_214" number={214} title="Export the numbers" actions={["run-again", "drop"]} endReason="time-limit" model="anthropic/claude-sonnet-5-5" {...props} />);
    await h.flush();
  };
  const buttons = () => [...h!.container.querySelectorAll<HTMLButtonElement>(".wm-fail-btns button")].map((b) => b.textContent);
  const button = (name: string) => [...h!.container.querySelectorAll<HTMLButtonElement>(".wm-fail-btns button")].find((b) => b.textContent === name)!;
  const dialog = () => h!.container.querySelector("dialog") as HTMLDialogElement;
  const press = (b: HTMLElement) => act(async () => void b.click());
  const toasts = () => useStore.getState().appToasts.map((t) => t.message);

  it("a time-limit failure the box can run again offers Run again and Drop, and no Reconnect", async () => {
    await open();
    expect(buttons()).toEqual(["Run again", "Drop"]);
  });

  it("a handed-over task the box can resume offers Resume first, then Run again and Drop; a lost login puts Reconnect after Resume", async () => {
    await open({ actions: ["resume", "run-again", "drop"] });
    expect(buttons()).toEqual(["Resume", "Run again", "Drop"]);
    h!.unmount();
    h = null;
    await open({ actions: ["resume", "run-again", "drop"], endReason: "OAuth access token has been revoked." });
    expect(buttons()).toEqual(["Resume", "Reconnect", "Run again", "Drop"]);
  });

  it("without `resume` in the box's actions there is no Resume button (a task that can't be picked up)", async () => {
    await open({ actions: ["run-again", "drop"] });
    expect(buttons()).not.toContain("Resume");
  });

  it("Resume asks the box to pick the task's job up, with its id and project, and says it did; it is not pressed twice", async () => {
    await open({ actions: ["resume", "run-again", "drop"] });
    await press(button("Resume"));
    expect(workResume).toHaveBeenCalledWith({ item: "itm_214", project: "envie" });
    expect(workRunAgain).not.toHaveBeenCalled();
    expect(toasts()).toEqual(["#214 is picking up where it left off."]);
    expect(button("Resume").disabled).toBe(true);
    expect(button("Run again").disabled, "the other actions wait for the screen to catch up too").toBe(true);
  });

  it("a Resume that waits for a free slot says it is queued", async () => {
    workResume.mockResolvedValue({ ok: true, queued: true });
    await open({ actions: ["resume", "drop"] });
    await press(button("Resume"));
    expect(toasts()).toEqual(["#214 is queued to pick up where it left off."]);
  });

  it("a refused Resume is the box's own sentence under the buttons, and nothing says it started", async () => {
    workResume.mockRejectedValue(new Error("A run of #214 is already queued or running"));
    await open({ actions: ["resume", "run-again", "drop"] });
    await press(button("Resume"));
    expect(h!.container.querySelector("[role=alert]")?.textContent).toBe("A run of #214 is already queued or running");
    expect(toasts()).toEqual([]);
    expect(button("Resume").disabled).toBe(false);
  });

  it("a failure the box can't start again offers Drop alone; nothing at all when the box offers nothing", async () => {
    await open({ actions: ["drop"] });
    expect(buttons()).toEqual(["Drop"]);
    h!.unmount();
    h = null;
    await open({ actions: [] });
    expect(h!.container.querySelector("[data-testid=wm-failure-actions]")).toBeNull();
  });

  it("Reconnect shows only for a lost login, before Run again, and opens Settings → Accounts on that provider's login", async () => {
    await open({ endReason: "OAuth access token has been revoked." });
    expect(buttons()).toEqual(["Reconnect", "Run again", "Drop"]);
    const before = vi.fn();
    h!.unmount();
    h = null;
    await open({ endReason: "OAuth access token has been revoked.", beforeReconnect: before });
    await press(button("Reconnect"));
    expect(before).toHaveBeenCalledTimes(1);
    expect(settingsAsked).toEqual([{ section: "accounts", provider: "claude" }]);
    expect(workRunAgain).not.toHaveBeenCalled();
  });

  it("the login to fix is the seat provider of the run's model", () => {
    expect([seatProviderOf("anthropic/claude-opus-5-5"), seatProviderOf("openai/gpt-6.2-sol"), seatProviderOf("xai/grok"), seatProviderOf(null)]).toEqual(["claude", "codex", undefined, undefined]);
  });

  it("Run again asks the box to run the task again, with its id and project, and says it did", async () => {
    await open();
    await press(button("Run again"));
    expect(workRunAgain).toHaveBeenCalledWith({ item: "itm_214", project: "envie" });
    expect(toasts()).toEqual(["#214 is queued to run again."]);
    expect(button("Run again").disabled, "not pressed twice while the screen catches up").toBe(true);
  });

  it("a refusal from the box is its own sentence under the buttons, and the task can be tried again", async () => {
    workRunAgain.mockRejectedValue(new Error("A run of #214 is already queued or running"));
    await open();
    await press(button("Run again"));
    expect(h!.container.querySelector("[role=alert]")?.textContent).toBe("A run of #214 is already queued or running");
    expect(toasts()).toEqual([]);
    expect(button("Run again").disabled).toBe(false);
  });

  it("Drop asks first: a native dialog naming the task, Cancel first and focused; Cancel drops nothing", async () => {
    await open();
    expect(dialog().hasAttribute("open")).toBe(false);
    await press(button("Drop"));
    expect(dialog().hasAttribute("open")).toBe(true);
    expect(dialog().querySelector("h1")?.textContent).toBe("Drop #214?");
    const [cancel, act1] = [...dialog().querySelectorAll("button")];
    expect([cancel.textContent, cancel.hasAttribute("autofocus"), act1.textContent]).toEqual(["Cancel", true, "Drop task"]);
    expect(dialog().textContent).toContain("Dropped after a failed run");
    await press(cancel);
    expect(workDrop).not.toHaveBeenCalled();
    expect(dialog().hasAttribute("open")).toBe(false);
  });

  it("confirming Drop closes the task through the box, and says so", async () => {
    await open();
    await press(button("Drop"));
    await press(dialog().querySelectorAll("button")[1]);
    expect(workDrop).toHaveBeenCalledWith({ item: "itm_214", project: "envie" });
    expect(toasts()).toEqual(["#214 was dropped."]);
  });

  it("a refused Drop says why and leaves the buttons to try again", async () => {
    workDrop.mockRejectedValue(new Error("#214 is closed already"));
    await open();
    await press(button("Drop"));
    await press(dialog().querySelectorAll("button")[1]);
    expect(h!.container.querySelector("[role=alert]")?.textContent).toBe("#214 is closed already");
    expect(button("Drop").disabled).toBe(false);
  });
});

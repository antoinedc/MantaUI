// @vitest-environment jsdom
//
// P9 (UI build plan A9.2, row 24): the toast region of the new shell. Top right and at most three; one action each and ×; artifact and failure toasts close after 8 s while a decision's stays; a native popover inside a
// labelled region; held while a modal is open; a toast whose control has focus is not closed by its timer; closing the toast that holds focus hands focus on.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, type Harness } from "../testHarness";
import { useStore } from "../store";
import { WmToasts, modalIsOpen } from "./WmToasts";
import { PING_TOAST_TTL_MS, pushPingToast, resetPingToasts, type PingToast } from "./pingToasts";

const decision = (id = "decision-envie"): PingToast => ({ id, kind: "decision", title: "Envie needs you", body: "Add a Report button or hide them?", action: "Answer", target: { kind: "decision", key: "question:sq_1" }, project: "envie", ttl: null });
const artifact = (id = "artifact-r1"): PingToast => ({ id, kind: "artifact", title: "Ready: TestFlight notes", body: "Envie · text to paste", action: "Open", target: { kind: "artifact", id: "art_1" }, project: "envie", ttl: PING_TOAST_TTL_MS });
const failure = (id = "failure-j1"): PingToast => ({ id, kind: "failure", title: "Ronda: a check failed", body: "Follow-up PR fix live check didn’t finish. Nobody has picked it up.", action: "Open", target: null, project: "ronda", ttl: PING_TOAST_TTL_MS });

describe("WmToasts", () => {
  let h: Harness | null = null;
  const onOpen = vi.fn();
  const toasts = () => [...(h!.container.querySelectorAll('[data-testid="wm-toast"]') as NodeListOf<HTMLElement>)];
  const stack = () => h!.container.querySelector('[data-testid="wm-toast-stack"]') as HTMLElement;
  const show = (...t: PingToast[]) => act(() => t.forEach(pushPingToast));
  // (the harness's flush waits on a real timer; these tests run on fake ones)
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    onOpen.mockClear();
    installMockApi({});
    useStore.setState({ appToasts: [], agentFileToast: null, systemNotice: null });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetPingToasts();
    document.body.innerHTML = "";
    vi.useRealTimers();
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).popover;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).showPopover;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).hidePopover;
  });
  const render = () => {
    h = mount(<WmToasts onOpen={onOpen} />);
  };

  it("is a region named Notifications that is in the page before any toast, holding a manual popover", () => {
    render();
    const region = h!.container.querySelector('[role="region"]') as HTMLElement;
    expect(region.getAttribute("aria-label")).toBe("Notifications");
    expect(stack().getAttribute("popover")).toBe("manual");
    expect(toasts()).toHaveLength(0);
  });

  it("shows a toast with its title, body, ONE action and a Close, newest on top", async () => {
    render();
    show(artifact(), decision());
    await settle();
    const t = toasts();
    expect(t.map((x) => x.querySelector("b")!.textContent)).toEqual(["Envie needs you", "Ready: TestFlight notes"]);
    expect(t[0].querySelectorAll(".wm-btn")).toHaveLength(1);
    expect(t[0].querySelector(".wm-btn")!.textContent).toBe("Answer");
    expect(t[0].querySelector('[aria-label="Close"]')).not.toBeNull();
    expect(t[0].textContent).toContain("Add a Report button or hide them?");
  });

  it("stacks at most three", async () => {
    render();
    show(decision("d1"), artifact("a1"), failure("f1"), artifact("a2"));
    await settle();
    expect(toasts()).toHaveLength(3);
    expect(toasts().map((x) => x.querySelector("b")!.textContent)).toEqual(["Ready: TestFlight notes", "Ronda: a check failed", "Ready: TestFlight notes"]);
  });

  it("an artifact and a failure toast close after 8 seconds; a decision's stays", async () => {
    render();
    show(decision(), artifact(), failure());
    await settle();
    await tick(PING_TOAST_TTL_MS - 1);
    expect(toasts()).toHaveLength(3);
    await tick(1);
    expect(toasts().map((x) => x.dataset.kind)).toEqual(["decision"]);
    await tick(10 * 60_000);
    expect(toasts().map((x) => x.dataset.kind)).toEqual(["decision"]);
  });

  it("the action leads where the ping leads and closes the toast; × closes it without leading anywhere", async () => {
    render();
    show(artifact(), decision());
    await settle();
    act(() => (toasts()[1].querySelector(".wm-btn") as HTMLButtonElement).click());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0][0].id).toBe("artifact-r1");
    expect(toasts()).toHaveLength(1);
    act(() => (toasts()[0].querySelector('[aria-label="Close"]') as HTMLButtonElement).click());
    expect(toasts()).toHaveLength(0);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("a toast whose control has focus is not closed by its timer until focus leaves", async () => {
    render();
    show(artifact());
    await settle();
    const close = toasts()[0].querySelector('[aria-label="Close"]') as HTMLButtonElement;
    act(() => close.focus());
    await tick(PING_TOAST_TTL_MS * 3);
    expect(toasts()).toHaveLength(1);
    act(() => close.blur());
    await tick(PING_TOAST_TTL_MS);
    expect(toasts()).toHaveLength(0);
  });

  it("nothing takes focus when a toast appears", async () => {
    render();
    const before = document.activeElement;
    show(decision());
    await settle();
    expect(document.activeElement).toBe(before);
  });

  it("closing the toast that holds focus moves focus to the next toast's Close", async () => {
    render();
    show(artifact("a1"), decision("d1"));
    await settle();
    const first = toasts()[0].querySelector('[aria-label="Close"]') as HTMLButtonElement;
    act(() => first.focus());
    act(() => first.click());
    await settle();
    expect(toasts()).toHaveLength(1);
    expect(document.activeElement).toBe(toasts()[0].querySelector('[aria-label="Close"]'));
  });

  it("is held while a modal is open and shown when it closes", async () => {
    render();
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    show(decision(), artifact());
    await settle();
    expect(toasts()).toHaveLength(0);
    await tick(PING_TOAST_TTL_MS * 2);
    act(() => dialog.removeAttribute("aria-modal"));
    dialog.removeAttribute("open");
    await tick(400);
    expect(toasts()).toHaveLength(2);
    await tick(PING_TOAST_TTL_MS);
    expect(toasts().map((x) => x.dataset.kind)).toEqual(["decision"]); // the 8 seconds ran once it was shown, not while it was held
  });

  it("modalIsOpen sees an open modal dialog and a modal shell, and ignores a closed dialog", () => {
    expect(modalIsOpen()).toBe(false);
    const d = document.createElement("dialog");
    document.body.appendChild(d);
    expect(modalIsOpen()).toBe(false);
    const m = document.createElement("div");
    m.setAttribute("aria-modal", "true");
    document.body.appendChild(m);
    expect(modalIsOpen()).toBe(true);
  });

  it("uses the native popover where the browser has it: shown with a toast, hidden with none", async () => {
    const open = new WeakSet<Element>();
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    proto.popover = null;
    const show1 = vi.fn(function (this: HTMLElement) { open.add(this); });
    const hide1 = vi.fn(function (this: HTMLElement) { open.delete(this); });
    proto.showPopover = show1;
    proto.hidePopover = hide1;
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, sel: string) { return sel === ":popover-open" ? open.has(this) : matches.call(this, sel); });
    render();
    expect(show1).not.toHaveBeenCalled();
    show(artifact());
    await settle();
    expect(show1).toHaveBeenCalledTimes(1);
    expect(stack().classList.contains("wm-toast-fixed")).toBe(false);
    act(() => (toasts()[0].querySelector('[aria-label="Close"]') as HTMLButtonElement).click());
    await settle();
    expect(hide1).toHaveBeenCalledTimes(1);
  });

  it("without popover support the stack is a fixed box and the toasts still show", async () => {
    render();
    show(decision());
    await settle();
    expect(stack().classList.contains("wm-toast-fixed")).toBe(true);
    expect(toasts()).toHaveLength(1);
  });

  it("a ping is announced once, in the live region when the browser has no ariaNotify", async () => {
    render();
    const live = () => (h!.container.querySelector('[aria-live="polite"]') as HTMLElement).textContent;
    expect(live()).toBe("");
    show(decision());
    await settle();
    expect(live()).toBe("Envie needs you. Add a Report button or hide them? Actions available");
  });

  it("uses ariaNotify where it exists, and leaves the live region empty", async () => {
    const say = vi.fn();
    (document as unknown as { ariaNotify: unknown }).ariaNotify = say;
    try {
      render();
      show(decision());
      await settle();
      expect(say).toHaveBeenCalledWith("Envie needs you. Add a Report button or hide them? Actions available");
      expect((h!.container.querySelector('[aria-live="polite"]') as HTMLElement).textContent).toBe("");
    } finally {
      delete (document as unknown as Record<string, unknown>).ariaNotify;
    }
  });

  it("the app's own toasts share the stack", async () => {
    render();
    act(() => useStore.getState().pushAppToast({ tone: "error", message: "Couldn’t open Envie: no window." }));
    show(artifact());
    await settle();
    expect(h!.container.textContent).toContain("Couldn’t open Envie: no window.");
    expect(h!.container.textContent).toContain("Ready: TestFlight notes");
    expect(stack().children).toHaveLength(2);
  });
});

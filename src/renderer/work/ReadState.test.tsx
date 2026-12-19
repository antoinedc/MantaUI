// @vitest-environment jsdom
//
// ReadState (UI build plan row 26): loading is the delayed loader; an error says what couldn't be loaded, with a Retry that asks again. Never a dead control.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "../testHarness";
import { ReadState } from "./ReadState";

describe("ReadState", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
  });

  it("an error names what couldn't be loaded, keeps the box's sentence as the tooltip and Retry asks again", () => {
    const onRetry = vi.fn();
    h = mount(<ReadState loading={false} error="Couldn't load this project's work. Try again" subject="this task’s history" onRetry={onRetry} />);
    const alert = h.container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Couldn’t load this task’s history.");
    expect(alert.getAttribute("title")).toBe("Couldn't load this project's work. Try again");
    const retry = [...alert.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
    act(() => retry.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("loading shows the loader only after 300 ms", () => {
    vi.useFakeTimers();
    h = mount(<ReadState loading error={null} subject="the project" onRetry={() => {}} />);
    expect(h.container.querySelector(".manta-loader")).toBeNull();
    act(() => void vi.advanceTimersByTime(300));
    expect(h.container.querySelector(".manta-loader")).not.toBeNull();
  });

  it("an error wins over loading (a failed first read is not still loading)", () => {
    h = mount(<ReadState loading error="x" subject="the project" onRetry={() => {}} />);
    expect(h.container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("renders nothing when it is neither loading nor failed", () => {
    h = mount(<ReadState loading={false} error={null} subject="the project" onRetry={() => {}} />);
    expect(h.container.innerHTML).toBe("");
  });
});

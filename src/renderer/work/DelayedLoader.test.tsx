// @vitest-environment jsdom
//
// DelayedLoader (UI build plan A0.6): a read that settles in under 300 ms never shows the circling loader; one that takes longer shows it, and it is gone the
// frame the read settles.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, useLayoutEffect } from "react";
import { mount, type Harness } from "../testHarness";
import { DelayedLoader, LOADER_DELAY_MS } from "./DelayedLoader";

describe("DelayedLoader", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
  });
  const loader = () => h!.container.querySelector(".manta-loader");
  const tick = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  it("waits 300 ms", () => {
    expect(LOADER_DELAY_MS).toBe(300);
  });

  it("renders nothing for a read that settles in under 300 ms", () => {
    vi.useFakeTimers();
    h = mount(<DelayedLoader pending />);
    expect(loader()).toBeNull();
    tick(299);
    expect(loader()).toBeNull();
    h.rerender(<DelayedLoader pending={false} />);
    tick(1000);
    expect(loader()).toBeNull();
  });

  it("shows the loader once the read has taken 300 ms, and drops it in the very render the read settles", () => {
    vi.useFakeTimers();
    h = mount(<DelayedLoader pending />);
    tick(300);
    expect(loader()).not.toBeNull();
    expect(h.container.querySelector('[role="status"] [aria-label="Loading"]')).not.toBeNull();
    h.rerender(<DelayedLoader pending={false} />);
    expect(loader()).toBeNull();
  });

  it("never paints the loader for a read that has settled, not even for one commit", () => {
    vi.useFakeTimers();
    const painted: boolean[] = [];
    // a layout effect runs after the DOM is committed and before the passive effects that tidy the hook's own state: it sees what the frame would show
    function Spy({ pending }: { pending: boolean }) {
      useLayoutEffect(() => {
        painted.push(document.querySelector(".manta-loader") != null);
      });
      return (
        <>
          <DelayedLoader pending={pending} />
          <i />
        </>
      );
    }
    h = mount(<Spy pending />);
    tick(400);
    painted.length = 0;
    h.rerender(<Spy pending={false} />);
    expect(painted).toEqual([false]);
  });

  it("starts the 300 ms again for the next read", () => {
    vi.useFakeTimers();
    h = mount(<DelayedLoader pending />);
    tick(400);
    h.rerender(<DelayedLoader pending={false} />);
    h.rerender(<DelayedLoader pending />);
    expect(loader()).toBeNull();
    tick(300);
    expect(loader()).not.toBeNull();
  });
});

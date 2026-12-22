import { afterEach, describe, expect, it, vi } from "vitest";
import { runLeave, setLeaveGuard } from "./leaveGuard";

let off: (() => void) | null = null;
afterEach(() => {
  off?.();
  off = null;
});

describe("the guard that asks before the shell leaves a page", () => {
  it("with no guard a move happens at once", () => {
    const go = vi.fn();
    runLeave(go);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it("with a guard the move waits for it, and happens only if the guard lets it", () => {
    let pending: (() => void) | null = null;
    off = setLeaveGuard((proceed) => (pending = proceed));
    const go = vi.fn();
    runLeave(go);
    expect(go).not.toHaveBeenCalled();
    pending!();
    expect(go).toHaveBeenCalledTimes(1);
  });

  it("taking the guard off lets moves through again; a guard that was replaced is not taken off by the old owner", () => {
    const first = vi.fn();
    const offFirst = setLeaveGuard(first);
    const second = vi.fn();
    off = setLeaveGuard(second);
    offFirst();
    runLeave(() => {});
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    off();
    off = null;
    const go = vi.fn();
    runLeave(go);
    expect(go).toHaveBeenCalledTimes(1);
  });
});

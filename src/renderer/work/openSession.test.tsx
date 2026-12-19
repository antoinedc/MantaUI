// @vitest-environment jsdom
//
// "Open session" of a task's status line reports both outcomes (AGENTS.md: never stub a control): the window is selected on success; a refusal, a throw and an
// unexpected answer each leave a sentence (`error`) and select nothing.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { useStore } from "../store";
import { useOpenSession } from "./openSession";

let hook: ReturnType<typeof useOpenSession>;
function Probe({ jobId }: { jobId: string | null }) {
  hook = useOpenSession(jobId);
  return <span data-testid="error">{hook.error ?? ""}</span>;
}

describe("useOpenSession", () => {
  let h: Harness | null = null;
  const activateWindow = vi.fn().mockResolvedValue(undefined);
  const refresh = vi.fn().mockResolvedValue(undefined);
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.clearAllMocks();
  });
  const setup = async (delegateOpenSession: () => Promise<unknown>, jobId: string | null = "job1") => {
    const { api } = installMockApi({ delegateOpenSession });
    resetStore();
    act(() => useStore.setState({ activateWindow, refresh } as never));
    h = mount(<Probe jobId={jobId} />);
    await h.flush();
    await act(async () => {
      await hook.open();
    });
    // wrapped: the mock api answers every property with a function, so awaiting it directly would wait for a `then` that never settles
    return { api };
  };
  const error = () => h!.container.querySelector('[data-testid="error"]')!.textContent;

  it("success re-lists the tree and selects the returned window", async () => {
    const { api } = await setup(() => Promise.resolve({ ok: true, tmuxSession: "proj", windowIndex: 4 }));
    expect(api.calls.delegateOpenSession).toEqual([[{ jobId: "job1" }]]);
    expect(refresh).toHaveBeenCalled();
    expect(activateWindow).toHaveBeenCalledWith("proj", 4);
    expect(error()).toBe("");
  });

  it("a refusal shows the box's sentence and selects nothing", async () => {
    await setup(() => Promise.resolve({ ok: false, error: "That session no longer exists" }));
    expect(error()).toBe("That session no longer exists");
    expect(activateWindow).not.toHaveBeenCalled();
  });

  it("a throw shows an error, and so does an unexpected answer", async () => {
    await setup(() => Promise.reject(new Error("unknown rpc channel: delegate:open-session")));
    expect(error()).toContain("unknown rpc channel");
    h!.unmount();
    await setup(() => Promise.resolve(undefined));
    expect(error()).toContain("unexpected answer");
    expect(activateWindow).not.toHaveBeenCalled();
  });

  it("with no job there is nothing to open", async () => {
    const { api } = await setup(() => Promise.resolve({ ok: true, tmuxSession: "p", windowIndex: 1 }), null);
    expect(api.calls.delegateOpenSession).toBeUndefined();
  });
});

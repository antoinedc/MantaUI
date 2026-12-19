// @vitest-environment jsdom
//
// useWorkRead (UI build plan §0 rule 3, E2): no polling; it refetches only on a hint that concerns what the screen shows, a burst is one refetch, and it stops
// listening when the screen goes away.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, type Harness } from "../testHarness";
import { useWorkRead, type WorkHints } from "./useWorkRead";

type Cb<T> = (p: T) => void;

function Probe({ read, hints, k = 0 }: { read: () => Promise<string>; hints?: WorkHints; k?: unknown }) {
  const r = useWorkRead<string>(read, k, hints);
  return <div data-testid="p" data-loading={String(r.loading)}>{r.data ?? ""}</div>;
}

describe("useWorkRead", () => {
  let h: Harness | null = null;
  let work: Set<Cb<{ projects: string[]; version: number }>>;
  let artifacts: Set<Cb<{ project: string }>>;
  let context: Set<Cb<{ key: string }>>;
  let resync: Set<Cb<{ sub: string }>>;
  let reads: number;
  const read = () => Promise.resolve(`r${++reads}`);
  const emitWork = (projects: string[]) => act(() => work.forEach((cb) => cb({ projects, version: 1 })));

  beforeEach(() => {
    reads = 0;
    work = new Set();
    artifacts = new Set();
    context = new Set();
    resync = new Set();
    const sub = <T,>(set: Set<Cb<T>>) => (cb: Cb<T>) => {
      set.add(cb);
      return () => void set.delete(cb);
    };
    installMockApi({ onWorkChanged: sub(work), onArtifactsChanged: sub(artifacts), onNeedsContext: sub(context), onStreamEvent: sub(resync) });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
  });
  const settle = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

  it("E2 reads once, and a screen left open for ten minutes asks nothing more", async () => {
    // before the mount, so any timer the hook starts is ours to advance; `shouldAdvanceTime` lets the harness's own flush (a setTimeout hop) run
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
    h = mount(<Probe read={read} hints={{ project: "envie" }} />);
    await h.flush();
    expect(reads).toBe(1);
    await settle(10 * 60_000);
    expect(reads).toBe(1);
  });

  it("E2 ten hints within a second cause one more read, not ten", async () => {
    h = mount(<Probe read={read} hints={{ project: "envie" }} />);
    await h.flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (let i = 0; i < 10; i++) {
      emitWork(["envie"]);
      await settle(100);
    }
    await settle(1100);
    expect(reads).toBe(2);
  });

  it("a work.changed hint for another project is not this screen's business; one for it, or for everything, is", async () => {
    h = mount(<Probe read={read} hints={{ project: "envie" }} />);
    await h.flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    emitWork(["ronda"]);
    await settle(1100);
    expect(reads).toBe(1);
    emitWork(["envie", "ronda"]);
    await settle(1100);
    expect(reads).toBe(2);
    emitWork([]); // an empty list means everything changed
    await settle(1100);
    expect(reads).toBe(3);
  });

  it("a box-wide screen (no project) refetches on any project's hint", async () => {
    h = mount(<Probe read={read} />);
    await h.flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    emitWork(["ronda"]);
    await settle(1100);
    expect(reads).toBe(2);
  });

  it("artifacts.changed concerns only a screen that shows artifacts, and only its project", async () => {
    h = mount(<Probe read={read} hints={{ project: "envie" }} />);
    await h.flush();
    expect(artifacts.size).toBe(0);
    h.unmount();
    reads = 0;
    h = mount(<Probe read={read} hints={{ project: "envie", artifacts: true }} />);
    await h.flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => artifacts.forEach((cb) => cb({ project: "ronda" })));
    await settle(1100);
    expect(reads).toBe(1);
    act(() => artifacts.forEach((cb) => cb({ project: "envie" })));
    await settle(1100);
    expect(reads).toBe(2);
  });

  it("needs.context concerns only the decision whose context is shown", async () => {
    h = mount(<Probe read={read} hints={{ needsContext: "q:item:itm_13:1" }} />);
    await h.flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => context.forEach((cb) => cb({ key: "q:item:itm_74:1" })));
    await settle(1100);
    expect(reads).toBe(1);
    act(() => context.forEach((cb) => cb({ key: "q:item:itm_13:1" })));
    await settle(1100);
    expect(reads).toBe(2);
  });

  it("workChanged: false leaves work.changed out: nothing is subscribed, and only its own needs.context key reads again", async () => {
    h = mount(<Probe read={read} hints={{ needsContext: "q:item:itm_13:1", workChanged: false }} />);
    await h.flush();
    expect(work.size).toBe(0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    emitWork([]);
    await settle(1100);
    expect(reads).toBe(1);
    act(() => context.forEach((cb) => cb({ key: "q:item:itm_13:1" })));
    await settle(1100);
    expect(reads).toBe(2);
  });

  it("a stream resync refetches, and the agent screens' own hints are not listened to", async () => {
    h = mount(<Probe read={read} hints={{ project: "envie" }} />);
    await h.flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => resync.forEach((cb) => cb({ sub: "resync" })));
    await settle(1100);
    expect(reads).toBe(2);
  });

  it("P0 review note: the hint filter belongs to the hook's restart key: the same screen shown for another project listens for THAT project, and for nothing of the old one", async () => {
    h = mount(<Probe read={read} hints={{ project: "envie" }} />);
    await h.flush();
    expect(reads).toBe(1);
    // the same screen, the same `key`, another project: no new read is asked for by the caller, the hook must restart on its own
    h.rerender(<Probe read={read} hints={{ project: "ronda" }} />);
    await h.flush();
    expect(reads).toBe(2);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    emitWork(["envie"]);
    await settle(1100);
    expect(reads).toBe(2); // envie is no longer what this screen shows
    emitWork(["ronda"]);
    await settle(1100);
    expect(reads).toBe(3);
    // and an artifacts screen that stops being one, or one that starts to be, is re-subscribed the same way
    vi.useRealTimers();
    h.rerender(<Probe read={read} hints={{ project: "ronda", artifacts: true }} />);
    await h.flush();
    expect(artifacts.size).toBe(1);
    h.rerender(<Probe read={read} hints={{ project: "ronda" }} />);
    await h.flush();
    expect(artifacts.size).toBe(0);
  });

  it("stops listening when the screen goes away", async () => {
    h = mount(<Probe read={read} hints={{ project: "envie", artifacts: true, needsContext: "k" }} />);
    await h.flush();
    expect([work.size, artifacts.size, context.size]).toEqual([1, 1, 1]);
    h.unmount();
    h = null;
    expect([work.size, artifacts.size, context.size]).toEqual([0, 0, 0]);
  });
});
